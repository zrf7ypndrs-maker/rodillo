// @ts-check
// The data API (launch session 3, server/API.md): the rider's rides, plan, workouts and notes, scoped to the
// session's user. Replaces what js/sync.js reads and writes in rodillo-data today, one endpoint per GitHubSync method.
//
//   GET  /api/me                         { user, role, limits }
//   GET  /api/rides                      the index: { version: 1, rides: RideSummary[] } (same entries as index.json)
//   GET  /api/rides/<id>                 one ride file (R2), 404 when it isn't this rider's
//   POST /api/rides/save    { rides }    idempotent by ride id; summaries worked out here (src/summary.js) -> index
//   POST /api/rides/delete  { ids }      -> index
//   GET  /api/<doc>                      { version, doc }   doc: plan | workouts | mine | notes
//   POST /api/<doc>         { version, doc }  -> { version } | 409 { error: 'stale', version, doc }
//   GET  /api/garage/<model>             a bike photo (WebP, R2 <user id>/garage/<model>.webp), 404 when there is none
//   POST /api/garage/<model> { image }   base64 WebP, at most LIMITS.photoBytes -> { ok, bytes }
//   GET  /api/import/rides               admin only: { prints: { <ride id>: fingerprint | null } } (launch session 7)
//   POST /api/import/rides  { rides, prints }  admin only: a save that keeps each ride's import fingerprint -> index
//   GET  /api/connections                { connections: [{ id, name, connectedAt, usedAt }] }: AI apps connected (session 8)
//   POST /api/connections/disconnect { id }  -> { ok } (the app's tokens end at once); another rider's id is 404
//
// Every D1 query carries user_id = the session's user, every R2 key starts with it. Writes are same-origin JSON
// POSTs (refuseRequest), refused before the session is looked at. Bodies are read with a byte limit before parsing.
import { refuseRequest } from './admin.js';
import { LIMITS } from './limits.js';
import { RIDE_ID, prepareRides } from './summary.js';
import { deleteRider } from './riders.js';
import { disconnect, listConnections } from './oauth.js';

/** @typedef {import('./auth.js').Env} Env */
/** @typedef {import('./types.js').DocName} DocName */
/** @typedef {import('./types.js').Route} Route */
/** @typedef {import('./types.js').GetSession} GetSession */
/** @typedef {import('./types.js').PreparedRide} PreparedRide */

/** @type {Record<string, DocName>} */
const DOC_PATHS = { '/api/plan': 'plan', '/api/workouts': 'workouts', '/api/mine': 'mine', '/api/notes': 'notes' };

/** Paths this module answers (src/index.js sends them here). */
export const DATA_PATH = /^\/api\/(me|rides(\/[^/]*)?|garage\/[^/]*|plan|workouts|mine|notes|account\/delete|import\/rides|connections(\/disconnect)?)$/;

/** A bike model id (js/engine/garage.js BIKE_MODELS keys, e.g. canyon-lux-trail-cf-7): the R2 key's last part. */
export const MODEL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * What a request asks for, or why it's refused. Pure.
 * @param {string} method @param {string} path
 * @returns {Route | { status: number, error: string }}
 */
export function routeOf(method, path) {
  /** @type {Route | null} */
  let r = null;
  if (path === '/api/me') r = { op: 'me', kind: 'read' };
  else if (path === '/api/account/delete') r = { op: 'deleteAccount', kind: 'write' };
  else if (path === '/api/rides') r = { op: 'index', kind: 'read' };
  else if (path === '/api/rides/save') r = { op: 'save', kind: 'write' };
  else if (path === '/api/rides/delete') r = { op: 'delete', kind: 'write' };
  else if (path === '/api/connections') r = { op: 'connections', kind: 'read' };
  else if (path === '/api/connections/disconnect') r = { op: 'disconnect', kind: 'write' };
  else if (path === '/api/import/rides') r = method === 'POST' ? { op: 'importRides', kind: 'write' } : { op: 'importPrints', kind: 'read' };
  else if (path.startsWith('/api/rides/')) {
    let id = '';
    try { id = decodeURIComponent(path.slice('/api/rides/'.length)); } catch { /* a broken %-escape: no such ride */ }
    if (!RIDE_ID.test(id)) return { status: 404, error: 'not_found' };
    r = { op: 'ride', kind: 'read', id };
  } else if (path.startsWith('/api/garage/')) {
    let model = '';
    try { model = decodeURIComponent(path.slice('/api/garage/'.length)); } catch { /* a broken %-escape: no such photo */ }
    if (!MODEL_ID.test(model)) return { status: 404, error: 'not_found' };
    r = method === 'POST' ? { op: 'putPhoto', kind: 'write', model } : { op: 'photo', kind: 'read', model };
  } else if (DOC_PATHS[path]) r = method === 'POST' ? { op: 'putDoc', kind: 'write', name: DOC_PATHS[path] } : { op: 'getDoc', kind: 'read', name: DOC_PATHS[path] };
  if (!r) return { status: 404, error: 'not_found' };
  if (r.kind === 'read' && method !== 'GET') return { status: 405, error: 'get_only' };
  return r;
}

/**
 * Why a document can't be stored, or null. Shapes are the rodillo-data files' shapes; content is never rewritten.
 * @param {DocName} name @param {unknown} doc
 */
export function checkDoc(name, doc) {
  if (name === 'notes') return typeof doc === 'string' ? null : 'notes are text';
  if (doc == null || typeof doc !== 'object' || Array.isArray(doc)) return `${name} is an object`;
  if ((name === 'workouts' || name === 'mine') && !Array.isArray(/** @type {{ workouts?: unknown }} */ (doc).workouts)) return `${name} needs a workouts list`;
  return null;
}

/** The R2 key of a rider's ride file. Both parts are checked (session user id, RIDE_ID). */
export const rideKey = (userId, id) => `${userId}/rides/${id}.json`;

/** The R2 key of a rider's bike photo. Both parts are checked (session user id, MODEL_ID). */
export const photoKey = (userId, model) => `${userId}/garage/${model}.webp`;

/** A WebP file starts RIFF <size> WEBP. @param {Uint8Array} b */
export const isWebp = (b) => b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP';

/**
 * A photo upload's body ({ image: base64 }) as bytes, or why it's refused. Pure.
 * @param {string} text @param {number} max image bytes
 * @returns {{ bytes: Uint8Array } | { status: number, error: string, why: string }}
 */
export function photoFrom(text, max) {
  let image;
  try { image = JSON.parse(text)?.image; } catch { image = null; }
  if (typeof image !== 'string' || !image) return { status: 400, error: 'bad_request', why: 'image: the WebP file, base64' };
  if (image.length > Math.ceil(max / 3) * 4) return { status: 413, error: 'too_large', why: `a photo is at most ${max} bytes` };
  let bin;
  try { bin = atob(image); } catch { return { status: 400, error: 'bad_request', why: 'image is not base64' }; }
  if (bin.length > max) return { status: 413, error: 'too_large', why: `a photo is at most ${max} bytes` };
  const bytes = new Uint8Array(bin.length); // a plain loop: Uint8Array.from with a callback is about 15x slower
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (!isWebp(bytes)) return { status: 400, error: 'bad_photo', why: 'a photo is a WebP file' };
  return { bytes };
}

/** The index answer, built from stored summary JSON without parsing it. @param {{ summary: string }[]} rows */
export const indexJson = (rows) => `{"version":1,"rides":[${rows.map((r) => r.summary).join(',')}]}`;

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
/** @param {unknown} body @param {number} [status] */
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS });
/** @param {string} text already JSON @param {number} [status] */
const raw = (text, status = 200) => new Response(text, { status, headers: HEADERS });
const tooLarge = (why) => json({ error: 'too_large', why, limits: LIMITS }, 413);

/**
 * The body as text, or null when it is longer than max bytes. Past max nothing more is kept, but reading goes on up
 * to 4 x max so the 413 reaches the client after its upload instead of resetting the connection; beyond that it stops.
 * @param {Request} req @param {number} max
 */
export async function readBody(req, max) {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 4 * max) { await reader.cancel().catch(() => {}); return null; }
    if (size <= max) parts.push(value);
  }
  if (size > max) return null;
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.byteLength; }
  return new TextDecoder().decode(all);
}

const INDEX_SQL = 'SELECT summary FROM rides WHERE user_id = ?1 ORDER BY id';
// import_print: the admin's import fingerprint (0007); a save from the app writes NULL, so the next import sends it again
const UPSERT_SQL = `INSERT INTO rides (user_id, id, started_at, duration_s, tss, r2_key, bytes, summary, saved_at, import_print)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
  ON CONFLICT (user_id, id) DO UPDATE SET started_at = excluded.started_at, duration_s = excluded.duration_s,
    tss = excluded.tss, r2_key = excluded.r2_key, bytes = excluded.bytes, summary = excluded.summary, saved_at = excluded.saved_at,
    import_print = excluded.import_print`;

/** @param {Env} env @param {string} uid */
async function index(env, uid) {
  const r = await env.DB.prepare(INDEX_SQL).bind(uid).all();
  return raw(indexJson(/** @type {any} */ (r.results)));
}

/** @param {Env} env @param {string} uid @param {string} id */
async function oneRide(env, uid, id) {
  const row = await env.DB.prepare('SELECT r2_key FROM rides WHERE user_id = ?1 AND id = ?2').bind(uid, id).first();
  const obj = row && await env.RIDES.get(String(row.r2_key));
  if (!obj) return json({ error: 'not_found' }, 404);
  return new Response(obj.body, { headers: HEADERS });
}

/**
 * A save (POST /api/rides/save), or the admin's import save (POST /api/import/rides, `prints` true: the body carries one
 * fingerprint per ride, kept on its row; a save from the app writes none).
 * @param {Request} req @param {Env} env @param {string} uid @param {number} now @param {boolean} [prints]
 */
async function saveRides(req, env, uid, now, prints = false) {
  const text = await readBody(req, LIMITS.rideBytes + 4096 + (prints ? 80 * LIMITS.batchRides : 0));
  if (text == null) return tooLarge(`a save is at most ${LIMITS.rideBytes} bytes`);
  const prep = prepareRides(text, LIMITS, { prints });
  if (!('rides' in prep)) return prep.status === 413 ? tooLarge(prep.why) : json({ error: prep.error, at: prep.at, why: prep.why }, prep.status);
  const enc = new TextEncoder();
  /** @type {(PreparedRide & { bytes: Uint8Array })[]} */
  const rides = prep.rides.map((r) => ({ ...r, bytes: enc.encode(r.file) }));
  // files first: the index never lists a ride whose file isn't there
  await Promise.all(rides.map((r) => env.RIDES.put(rideKey(uid, r.id), r.bytes, { httpMetadata: { contentType: 'application/json' } })));
  const up = env.DB.prepare(UPSERT_SQL);
  const res = await env.DB.batch([
    ...rides.map((r) => up.bind(uid, r.id, r.startedAt, r.durationS, r.tss, rideKey(uid, r.id), r.bytes.byteLength, r.summary, now, r.print)),
    env.DB.prepare(INDEX_SQL).bind(uid),
  ]);
  return raw(indexJson(/** @type {any} */ (res.at(-1).results)));
}

/** @param {Request} req @param {Env} env @param {string} uid */
async function deleteRides(req, env, uid) {
  const text = await readBody(req, 16 * 1024);
  if (text == null) return tooLarge('a delete is at most 16 KB');
  let ids;
  try { ids = JSON.parse(text)?.ids; } catch { ids = null; }
  if (!Array.isArray(ids) || !ids.length || ids.some((x) => typeof x !== 'string' || !RIDE_ID.test(x))) return json({ error: 'bad_request', why: 'ids: a list of ride ids' }, 400);
  if (ids.length > LIMITS.deleteIds) return tooLarge(`at most ${LIMITS.deleteIds} ids per delete`);
  const uniq = [...new Set(ids)];
  const marks = uniq.map((_, i) => `?${i + 2}`).join(', ');
  const res = await env.DB.batch([
    env.DB.prepare(`DELETE FROM rides WHERE user_id = ?1 AND id IN (${marks}) RETURNING r2_key`).bind(uid, ...uniq),
    env.DB.prepare(INDEX_SQL).bind(uid),
  ]);
  const keys = /** @type {{ r2_key: string }[]} */ (res[0].results).map((r) => String(r.r2_key));
  // D1 first: a file left behind if R2 fails here can't be read (reads check D1) and goes with the account
  if (keys.length) await env.RIDES.delete(keys).catch((e) => console.error('r2 delete', keys.length, e?.message));
  return raw(indexJson(/** @type {any} */ (res[1].results)));
}

/** @param {Env} env @param {string} uid @param {DocName} name */
async function getDoc(env, uid, name) {
  const row = await env.DB.prepare('SELECT body, version FROM docs WHERE user_id = ?1 AND name = ?2').bind(uid, name).first();
  return raw(row ? `{"version":${Number(row.version)},"doc":${row.body}}` : '{"version":0,"doc":null}');
}

/**
 * Writes a doc if the version sent is still the current one (0 = create). Check and write are one statement.
 * @param {Request} req @param {Env} env @param {string} uid @param {DocName} name @param {number} now
 */
async function putDoc(req, env, uid, name, now) {
  const max = name === 'notes' ? LIMITS.notesBytes : LIMITS.docBytes;
  const text = await readBody(req, max + 1024);
  if (text == null) return tooLarge(`${name} is at most ${max} bytes`);
  let b;
  try { b = JSON.parse(text); } catch { b = null; }
  const version = b?.version;
  if (!Number.isInteger(version) || version < 0) return json({ error: 'bad_request', why: 'version: the version read (0 to create)' }, 400);
  const why = checkDoc(name, b.doc);
  if (why) return json({ error: 'bad_doc', why }, 400);
  const body = JSON.stringify(b.doc);
  if (body.length > max) return tooLarge(`${name} is at most ${max} characters`);
  const done = version === 0
    ? await env.DB.prepare('INSERT INTO docs (user_id, name, body, version, updated_at) VALUES (?1, ?2, ?3, 1, ?4) ON CONFLICT (user_id, name) DO NOTHING RETURNING version')
      .bind(uid, name, body, now).first()
    : await env.DB.prepare('UPDATE docs SET body = ?3, version = version + 1, updated_at = ?4 WHERE user_id = ?1 AND name = ?2 AND version = ?5 RETURNING version')
      .bind(uid, name, body, now, version).first();
  if (done) return json({ version: Number(done.version) });
  const cur = await env.DB.prepare('SELECT body, version FROM docs WHERE user_id = ?1 AND name = ?2').bind(uid, name).first();
  return raw(cur ? `{"error":"stale","version":${Number(cur.version)},"doc":${cur.body}}` : '{"error":"stale","version":0,"doc":null}', 409);
}

/** @param {Env} env @param {string} uid @param {string} model */
async function photo(env, uid, model) {
  const obj = await env.RIDES.get(photoKey(uid, model));
  if (!obj) return json({ error: 'not_found' }, 404);
  return new Response(obj.body, { headers: { 'content-type': 'image/webp', 'cache-control': 'private, no-store' } });
}

/** @param {Request} req @param {Env} env @param {string} uid @param {string} model */
async function putPhoto(req, env, uid, model) {
  const text = await readBody(req, Math.ceil(LIMITS.photoBytes / 3) * 4 + 1024);
  if (text == null) return tooLarge(`a photo is at most ${LIMITS.photoBytes} bytes`);
  const p = photoFrom(text, LIMITS.photoBytes);
  if (!('bytes' in p)) return p.status === 413 ? tooLarge(p.why) : json({ error: p.error, why: p.why }, p.status);
  await env.RIDES.put(photoKey(uid, model), p.bytes, { httpMetadata: { contentType: 'image/webp' } });
  return json({ ok: true, bytes: p.bytes.byteLength });
}

/**
 * Delete my account (launch session 6): everything of this rider's goes (src/riders.js deleteRider, the same routine as
 * the admin's Delete). The body must say { confirm: 'DELETE' } (the word the rider typed). The admin's own account is
 * refused: it would leave Rodillo without an admin.
 * @param {Request} req @param {Env} env @param {string} uid
 */
async function deleteAccount(req, env, uid) {
  const text = await readBody(req, 1024);
  let b;
  try { b = JSON.parse(text ?? ''); } catch { b = null; }
  if (b?.confirm !== 'DELETE') return json({ error: 'confirm', why: 'confirm: DELETE' }, 400);
  const r = await env.DB.prepare('SELECT role FROM "user" WHERE id = ?1').bind(uid).first();
  if (r?.role === 'admin') return json({ error: 'admin_account' }, 403);
  const { objects } = await deleteRider(env, uid);
  return json({ ok: true, objects });
}

/** The role is read from D1 on every admin request (CLAUDE.md): a change in the console counts at once. */
const isAdmin = async (env, uid) => (await env.DB.prepare('SELECT role FROM "user" WHERE id = ?1').bind(uid).first())?.role === 'admin';

/**
 * The import's fingerprints of this rider's rides (GET /api/import/rides): every ride id, with the fingerprint the
 * import last saved it with, or null when the app saved it (or the import never did). One query.
 * @param {Env} env @param {string} uid
 */
async function importPrints(env, uid) {
  const r = await env.DB.prepare('SELECT id, import_print FROM rides WHERE user_id = ?1 ORDER BY id').bind(uid).all();
  /** @type {Record<string, string | null>} */
  const prints = {};
  for (const row of /** @type {{ id: string, import_print: string | null }[]} */ (r.results)) prints[row.id] = row.import_print ?? null;
  return json({ prints });
}

/**
 * Disconnect an AI app (Settings > Account, launch session 8): the connection and its tokens go at once.
 * @param {Request} req @param {Env} env @param {string} uid
 */
async function disconnectApp(req, env, uid) {
  const text = await readBody(req, 1024);
  let id;
  try { id = JSON.parse(text ?? '')?.id; } catch { id = null; }
  if (typeof id !== 'string' || !/^rdg_[A-Za-z0-9_-]{1,40}$/.test(id)) return json({ error: 'bad_request', why: 'id: a connection id from GET /api/connections' }, 400);
  return (await disconnect(env, uid, id)) ? json({ ok: true }) : json({ error: 'not_found' }, 404);
}

/**
 * Handles the data paths (DATA_PATH). The caller has already made sure the secrets exist.
 * @param {Request} req @param {Env} env
 * @param {{ getSession: GetSession, now?: () => number }} deps
 */
export async function dataApi(req, env, { getSession, now = Date.now }) {
  const route = routeOf(req.method, new URL(req.url).pathname);
  if (!('op' in route)) return json({ error: route.error }, route.status);
  // A write refused before its body is read reads it first (bounded, not parsed): answering while the upload is still
  // coming can reset the connection, and the app must see the 401 or 403, not a network error.
  const early = async (error, status) => {
    if (route.kind === 'write') await readBody(req, LIMITS.rideBytes + 4096).catch(() => null);
    return json({ error }, status);
  };
  if (route.kind === 'write') {
    const refused = refuseRequest(req, env.BETTER_AUTH_URL);
    if (refused) return early(refused.error, refused.status);
  }
  const s = await getSession(req.headers).catch(() => null);
  const uid = s?.user?.id;
  if (!uid) return early('signed_out', 401);
  // the rodillo-data import is the admin's own tool (launch session 7): a rider is refused, nothing is read or written
  if ((route.op === 'importPrints' || route.op === 'importRides') && !(await isAdmin(env, uid))) return early('admin_only', 403);
  switch (route.op) {
    case 'me': {
      const r = await env.DB.prepare('SELECT role FROM "user" WHERE id = ?1').bind(uid).first();
      const { email, name = null, image = null } = s.user;
      return json({ user: { id: uid, email, name, image }, role: r?.role === 'admin' ? 'admin' : 'rider', limits: LIMITS });
    }
    case 'index': return index(env, uid);
    case 'ride': return oneRide(env, uid, route.id);
    case 'save': return saveRides(req, env, uid, now());
    case 'delete': return deleteRides(req, env, uid);
    case 'getDoc': return getDoc(env, uid, route.name);
    case 'photo': return photo(env, uid, route.model);
    case 'putPhoto': return putPhoto(req, env, uid, route.model);
    case 'deleteAccount': return deleteAccount(req, env, uid);
    case 'importPrints': return importPrints(env, uid);
    case 'importRides': return saveRides(req, env, uid, now(), true);
    case 'connections': return json({ connections: await listConnections(env, uid) });
    case 'disconnect': return disconnectApp(req, env, uid);
    default: return putDoc(req, env, uid, route.name, now());
  }
}
