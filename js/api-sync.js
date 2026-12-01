// @ts-check
// The rider's data through the Rodillo API (server/API.md, launch session 4): the same interface GitHubSync had, so
// every caller kept its shape. Same-origin fetches to /api/...: the session cookie goes along (fetch's default for the
// same origin), no tokens, no CORS. Paths are the rodillo-data file names the callers always used (coach/plan.json,
// index.json, rides/YYYY/<id>.json); apiPath() maps them to endpoints. Versions stand in for git shas: `{ sha: version, json: doc }`.

import { MINE_PATH } from './mine.js';

export { MINE_PATH };

export const PLAN_PATH = 'coach/plan.json';
export const WORKOUTS_PATH = 'coach/workouts.json';
export const NOTES_PATH = 'coach/PROGRAM.md';

/** What one fingerprint adds to an import save's body: 64 hex digits, two quotes and a comma. */
export const PRINT_CHARS = 67;
/** Read-modify-write tries before giving up (a stale version means another device or the coach wrote in between). */
export const TRIES = 3;
/** Packing again after a 413 (the server's limits changed since /api/me): at most this many times per import. */
export const REPACKS = 2;

/** The limits the server sends in /api/me and every 413 (server/src/limits.js). Used until /api/me has answered. */
export const DEFAULT_LIMITS = Object.freeze({ rideBytes: 384 * 1024, batchBytes: 256 * 1024, batchRides: 10, deleteIds: 50, docBytes: 512 * 1024, notesBytes: 256 * 1024, photoBytes: 256 * 1024 });

const DOCS = { [PLAN_PATH]: 'plan', [WORKOUTS_PATH]: 'workouts', [MINE_PATH]: 'mine', [NOTES_PATH]: 'notes' };
const RIDE_PATH = /^rides\/\d{4}\/(.+)\.json$/;

/**
 * The endpoint behind a rodillo-data path, or null for a path the API doesn't have. Pure.
 * @param {string} path
 * @returns {{ kind: 'doc', url: string } | { kind: 'index', url: string } | { kind: 'ride', url: string } | null}
 */
export function apiPath(path) {
  if (DOCS[path]) return { kind: 'doc', url: `/api/${DOCS[path]}` };
  if (path === 'index.json') return { kind: 'index', url: '/api/rides' };
  const m = path.match(RIDE_PATH);
  return m ? { kind: 'ride', url: `/api/rides/${encodeURIComponent(m[1])}` } : null;
}

/** Characters of a save's body for these ride files, as the server counts them (`{"rides":[a,b]}`). */
const bodyLen = (lens) => 11 + lens.reduce((a, b) => a + b, 0) + Math.max(0, lens.length - 1);

/**
 * Splits ride files into saves the server takes (server/API.md, "Batches"): in order, a new batch when the next ride
 * would pass `batchRides` or `batchBytes`. A ride bigger than `batchBytes` goes alone. Pure: lens are JSON lengths.
 * @param {number[]} lens
 * @param {{ batchRides: number, batchBytes: number, rideBytes: number }} limits
 * @returns {number[][]} indexes into lens, one list per save
 */
export function packBatches(lens, limits) {
  /** @type {number[][]} */
  const out = [];
  let cur = [];
  for (let i = 0; i < lens.length; i++) {
    const next = [...cur.map((j) => lens[j]), lens[i]];
    if (cur.length && (next.length > limits.batchRides || bodyLen(next) > limits.batchBytes)) { out.push(cur); cur = []; }
    cur.push(i);
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Why a ride can't be saved at all with these limits, or '' (bigger than one ride alone may be). */
export const tooBig = (len, limits) => (bodyLen([len]) > limits.rideBytes + 4096 || len > limits.rideBytes
  ? `A ride is too big to save (${Math.round(len / 1024)} KB, the most is ${Math.round(limits.rideBytes / 1024)} KB).` : '');

/** @param {Uint8Array} bytes */
function b64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** @typedef {Error & { status?: number, body?: any }} ApiError */
/** @typedef {import('./types.js').RideDoc} RideDoc */
/** @typedef {import('./types.js').RideSummary} RideSummary */
/** @typedef {{ version: 1, rides: RideSummary[] }} RideIndex */

export class ApiSync {
  /**
   * @param {object} [o]
   * @param {(input: string, init?: RequestInit) => Promise<Response>} [o.fetchImpl] Tests pass their own.
   * @param {() => void} [o.onSignedOut] Called on any 401: the session ended (the app shows "Sign in again").
   * @param {string} [o.base] Origin for tests outside a browser; '' = this page's origin.
   */
  constructor({ fetchImpl, onSignedOut = () => {}, base = '' } = {}) {
    this.fetch = fetchImpl || ((input, init) => fetch(input, init));
    this.onSignedOut = onSignedOut;
    this.base = base;
    /** @type {typeof DEFAULT_LIMITS} */
    this.limits = { ...DEFAULT_LIMITS };
    this.limitsRead = false;
  }

  /** Signed in means a session, which this client only learns from the server; the app decides when to build one. */
  get configured() { return true; }

  /**
   * One call. 404 is null (as GitHub's 404 was); every other error throws with `status` and the parsed `body`.
   * @param {string} url @param {any} [body] JSON to POST @param {boolean} [raw] return the Response itself
   */
  async call(url, body, raw = false) {
    /** @type {RequestInit} */
    const init = body === undefined
      ? { method: 'GET', cache: 'no-store' }
      : { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) };
    const res = await this.fetch(`${this.base}${url}`, init);
    if (res.status === 404) return null;
    if (res.ok) return raw ? res : res.json();
    const text = await res.text().catch(() => '');
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    if (res.status === 401) this.onSignedOut();
    const err = /** @type {ApiError} */ (new Error(res.status === 401 ? 'Signed out. Sign in again in Settings.' : `Rodillo ${res.status}: ${parsed?.error || text.slice(0, 120)}${parsed?.why ? ` (${parsed.why})` : ''}`));
    err.status = res.status;
    err.body = parsed;
    if (parsed?.limits) this.takeLimits(parsed.limits);
    throw err;
  }

  /** @param {Partial<typeof DEFAULT_LIMITS>} l */
  takeLimits(l) { if (l && typeof l === 'object') { this.limits = { ...this.limits, ...l }; this.limitsRead = true; } }

  /** The account: `{ user, role, limits }`. A 401 throws (signed out). */
  async me() {
    const m = await this.call('/api/me');
    if (!m?.user) throw Object.assign(new Error('Signed out. Sign in again in Settings.'), { status: 401 });
    this.takeLimits(m.limits);
    return m;
  }

  /** What GitHubSync.test() was: proves the session works. */
  test() { return this.me(); }

  /** @param {string} path @returns {Promise<{ sha: number | null, json: any } | null>} */
  async getJson(path) {
    const p = apiPath(path);
    if (!p) throw new Error(`No API for ${path}`);
    const r = await this.call(p.url);
    if (!r) return null;
    if (p.kind === 'doc') return r.doc == null ? null : { sha: r.version, json: r.doc };
    return { sha: null, json: r };
  }

  /**
   * Writes a versioned doc with the version it was read at (0 or none = create). A stale version throws status 409
   * with `body` = `{ error: 'stale', version, doc }`, the current one. `message` is ignored (no history in D1).
   * @param {string} path @param {any} obj @param {string} [_message] @param {number | null} [sha]
   */
  async putJson(path, obj, _message, sha) {
    const p = apiPath(path);
    if (p?.kind !== 'doc') throw new Error(`${path} is not a document`);
    return this.call(p.url, { version: sha || 0, doc: obj });
  }

  /** Overwrites a doc whatever its version (unused by the app, kept with the interface). */
  async putJsonFresh(path, obj, message) {
    for (let attempt = 0; ; attempt++) {
      const cur = await this.getJson(path);
      try { return await this.putJson(path, obj, message, cur?.sha); }
      catch (e) { if (attempt >= 1 || e.status !== 409) throw e; }
    }
  }

  /**
   * Read, `fn(doc)` in place, write with the version read; on 409 `fn` runs again on the doc the 409 returned (no extra
   * GET), up to TRIES writes. `empty()` stands in for a doc that doesn't exist yet (version 0). Returns the doc written.
   * @param {string} path @param {(doc: any) => void} fn @param {string} [message] @param {(() => any) | null} [empty]
   */
  async updateJson(path, fn, message, empty = () => ({})) {
    const first = await this.getJson(path);
    let cur = first ? { version: first.sha, doc: first.json } : { version: 0, doc: null };
    for (let attempt = 0; attempt < TRIES; attempt++) {
      if (cur.doc == null && !empty) throw new Error(`${path} not found`);
      const doc = cur.doc ?? empty();
      fn(doc);
      try {
        await this.putJson(path, doc, message, cur.version);
        return doc;
      } catch (e) {
        if (e.status !== 409 || !e.body) throw e;
        cur = { version: e.body.version || 0, doc: e.body.doc ?? null };
      }
    }
    throw new Error(`Could not update ${path} after ${TRIES} attempts`);
  }

  /**
   * A text doc (the coach notes, coach/PROGRAM.md), read-modify-write like updateJson: `fn(text)` returns the new text
   * ('' when there are no notes yet), run again on the current text after a 409. Returns the text written.
   * @param {string} path @param {(text: string) => string} fn @param {string} [message]
   */
  async updateText(path, fn, message) {
    const first = await this.getJson(path);
    let cur = first ? { version: first.sha, doc: first.json } : { version: 0, doc: null };
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const text = fn(typeof cur.doc === 'string' ? cur.doc : '');
      try {
        await this.putJson(path, text, message, cur.version);
        return text;
      } catch (e) {
        if (e.status !== 409 || !e.body) throw e;
        cur = { version: e.body.version || 0, doc: e.body.doc ?? null };
      }
    }
    throw new Error(`Could not update ${path} after ${TRIES} attempts`);
  }

  /** The plan, read-modify-write (settings, FTP, the coach's edits share its version). Throws when there is no plan. */
  updatePlan(fn, message) { return this.updateJson(PLAN_PATH, fn, message, null); }

  /** Limits from /api/me, read once per client before the first ride save. */
  async readLimits() { if (!this.limitsRead) await this.me(); return this.limits; }

  /**
   * Saves ride files in as few requests as the limits allow, `onProgress(done, total)` after each. A 413 means the
   * limits changed: the answer carries the new ones, and what isn't saved yet is packed again (REPACKS times at most).
   * Returns the index after the last save.
   * @param {RideDoc[]} docs @param {string} [_message] @param {(done: number, total: number) => void} [onProgress]
   * @returns {Promise<RideIndex>}
   */
  pushRides(docs, _message, onProgress = () => {}) {
    return this.saveAll('/api/rides/save', docs.map((d) => JSON.stringify(d)), null, onProgress);
  }

  /**
   * The packing loop behind pushRides() and importRides(): ride texts in saves within the limits; with `prints` (the
   * import's fingerprints, same order) each save also carries `prints` for its rides, and counts them in its size.
   * @param {string} url @param {string[]} texts @param {string[] | null} prints
   * @param {(done: number, total: number) => void} onProgress
   * @returns {Promise<RideIndex>}
   */
  async saveAll(url, texts, prints, onProgress) {
    const extra = prints ? PRINT_CHARS : 0;
    let limits = await this.readLimits(), from = 0, repacks = 0, index = null;
    while (from < texts.length) {
      const base = from, rest = texts.slice(base);
      const big = rest.map((t) => tooBig(t.length + extra, limits)).find(Boolean);
      if (big) throw Object.assign(new Error(big), { status: 413 });
      const batches = packBatches(rest.map((t) => t.length + extra), { ...limits, batchBytes: limits.batchBytes - (prints ? 12 : 0) });
      try {
        for (const b of batches) {
          const pr = prints ? `,"prints":${JSON.stringify(b.map((i) => prints[base + i]))}` : '';
          index = await this.call(url, `{"rides":[${b.map((i) => rest[i]).join(',')}]${pr}}`);
          from += b.length;
          onProgress(from, texts.length);
        }
      } catch (e) {
        if (e.status !== 413 || repacks >= REPACKS) throw e;
        repacks++;
        if (!e.body?.limits) this.limitsRead = false; // no limits in the answer: ask /api/me again
        limits = await this.readLimits();
      }
    }
    return index || /** @type {RideIndex} */ (await this.call('/api/rides'));
  }

  /**
   * The admin's rodillo-data import (launch session 7): the fingerprint the import last saved each ride with, by ride
   * id (null = the app saved it, or the import never did). Riders get 403 admin_only.
   * @returns {Promise<Record<string, string | null>>}
   */
  async importPrints() { return (await this.call('/api/import/rides'))?.prints || {}; }

  /**
   * Saves ride files the way pushRides() does, keeping each one's import fingerprint (`texts[i]` is sent as is, so the
   * fingerprint is of exactly what was saved). Admin only. Returns the index after the last save.
   * @param {string[]} texts ride files as JSON text @param {string[]} prints @param {(done: number, total: number) => void} [onProgress]
   */
  importRides(texts, prints, onProgress = () => {}) { return this.saveAll('/api/import/rides', texts, prints, onProgress); }

  /** One recorded ride: one save, returns the index. @param {RideDoc} ride */
  pushRide(ride) { return this.pushRides([ride]); }

  /** @param {string} id @returns {Promise<RideIndex>} */
  deleteRide(id) { return this.call('/api/rides/delete', { ids: [id] }); }

  /** Several rides in one request (at most `limits.deleteIds`): the import's mirror. @param {string[]} ids @returns {Promise<RideIndex>} */
  deleteRides(ids) { return this.call('/api/rides/delete', { ids }); }

  /** @returns {Promise<RideSummary[]>} */
  async fetchIndex() { return (await this.call('/api/rides'))?.rides || []; }

  /** A bike photo as a data URL, or null when this rider has none for that model. @param {string} model */
  async photo(model) {
    const res = await this.call(`/api/garage/${encodeURIComponent(model)}`, undefined, true);
    if (!res) return null;
    const type = res.headers.get('content-type') || 'image/webp';
    return `data:${type};base64,${b64(new Uint8Array(await res.arrayBuffer()))}`;
  }

  /** Stores a bike photo (WebP bytes). @param {string} model @param {Uint8Array} bytes */
  putPhoto(model, bytes) { return this.call(`/api/garage/${encodeURIComponent(model)}`, { image: b64(bytes) }); }

  /**
   * Deletes the account and everything in it on the server (POST /api/account/delete): rides, plan, notes, workouts,
   * photos, sessions. The admin's account is refused (403 admin_account). Throws with `status` and `body` like `call`.
   */
  deleteAccount() { return this.call('/api/account/delete', { confirm: 'DELETE' }); }

  /**
   * The AI apps connected to this account through Rodillo's MCP server (launch session 8), newest first.
   * @returns {Promise<import('./account.js').Connection[]>}
   */
  async connections() { return (await this.call('/api/connections'))?.connections || []; }

  /** Disconnects one AI app: its access ends at once. @param {string} id a connection id from connections() */
  disconnectApp(id) { return this.call('/api/connections/disconnect', { id }); }

  /** Ends the session on the server (Better Auth). Signed out already is fine. */
  async signOut() {
    const res = await this.fetch(`${this.base}/api/auth/sign-out`, { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: '{}' });
    if (!res.ok && res.status !== 401) throw Object.assign(new Error(`Sign-out failed (${res.status})`), { status: res.status });
  }

  /**
   * Starts Continue with Google; resolves to the Google URL to go to. `back` is where Google sends the rider after.
   * @param {string} back @param {string} [backOnError]
   */
  async signInUrl(back, backOnError = back) {
    const res = await this.fetch(`${this.base}/api/auth/sign-in/social`, {
      method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google', callbackURL: back, errorCallbackURL: backOnError }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.url) throw new Error("Google sign-in didn't start. Try again.");
    return j.url;
  }
}
