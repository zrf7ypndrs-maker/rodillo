// @ts-check
// The admin's rodillo-data import (launch session 7): Agustín's private repo, downloaded from GitHub as a zip (Code >
// Download ZIP), mirrored into his Rodillo account through the usual API client. Everything is worked out in the
// browser; the server only sees normal API calls plus the admin-only import save (POST /api/import/rides), which keeps
// a fingerprint per ride so running the import again sends only the rides whose file changed.
//
//   openDataZip(blob)       the zip's files, its top folder (rodillo-data-main/) taken off
//   dataFromFiles(files)    what the import brings: plan, coach workouts, Mine, notes, rides, photos, and what it skips
//   importPlan / importMine the docs as they'll be stored (a mirror of the zip, plus the fills sessions 5 and 6 asked for)
//   planImport(data, server, now)  what would change: rides to add, update and remove, docs, photos (pure)
//   runImport(api, data, o) reads the account, asks (o.confirm), writes, checks the plan, returns the report
//   reportLines(report)     the report in plain words
//
// Pure except openDataZip (zip reading), fingerprints (crypto.subtle) and runImport (the API). No DOM: the button and
// the questions are in js/settings.js. Tested in test/dataimport.mjs against test/fake-api.mjs and a fixture zip
// shaped like the real repo.
import { zipEntries, zipRead } from './importer.js';
import { PLAN_PATH, WORKOUTS_PATH, NOTES_PATH, MINE_PATH } from './api-sync.js';
import { BIKE_MODELS, bikeFromModel } from './engine/garage.js';
import { checkPlan } from './plancheck.js';
import { emptyMine } from './mine.js';

/** @typedef {import('./types.js').Workout} Workout */
/** @typedef {import('./types.js').RideDoc} RideDoc */

/**
 * The values github.io used when the plan didn't set them, where the app on `launch` starts a new rider differently
 * (launch session 5: FTP 150, 75 kg, an empty garage). Written into the imported plan when it doesn't have them, so
 * Agustín's numbers don't change on the way over. Everything else in DEFAULT_SETTINGS is the same on both.
 */
export const GITHUB_IO_DEFAULTS = Object.freeze({ ftp: 200, riderKg: 77 });

/** github.io's garage when settings.garage was null: every built-in model, in order (the two Canyons). */
export const githubIoGarage = () => Object.keys(BIKE_MODELS).map((m) => bikeFromModel(m));

/** Bike photos the server takes: at most this many bytes (server/src/limits.js photoBytes). */
export const PHOTO_BYTES = 256 * 1024;

/** Rides deleted per request when mirroring (server/src/limits.js deleteIds). */
export const DELETE_CHUNK = 50;

/** Why a file of the repo isn't imported, by where it is. First match wins. */
const SKIP_RULES = [
  [/^coach\/DAILY\.md$/, "the daily coach's instructions: they stay in the repo"],
  [/^whoop\//, 'WHOOP is paused: nothing in the account holds it'],
  [/^(scripts|\.github)\//, "the repo's own tools"],
  [/^[^/]+\.md$|^\.git/, 'about the repo, not training data'],
];

const dec = new TextDecoder();
const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

/** JSON with object keys sorted: two docs are the same when this is. @param {unknown} x */
export function stable(x) {
  if (Array.isArray(x)) return `[${x.map(stable).join(',')}]`;
  if (isObj(x)) return `{${Object.keys(/** @type {object} */ (x)).sort().filter((k) => x[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(x[k])}`).join(',')}}`;
  return JSON.stringify(x ?? null);
}
export const sameDoc = (a, b) => stable(a) === stable(b);

/** A WebP file starts RIFF <size> WEBP. @param {Uint8Array} b */
export const isWebp = (b) => b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP';

/**
 * The zip's files by path, with GitHub's one top folder (rodillo-data-main/) taken off.
 * @param {Blob} blob
 * @returns {Promise<Map<string, Uint8Array>>}
 */
export async function openDataZip(blob) {
  const entries = await zipEntries(blob);
  /** @type {Map<string, Uint8Array>} */
  const raw = new Map();
  for (const e of entries) raw.set(e.name, await zipRead(blob, e));
  return stripTop(raw);
}

/**
 * Takes off one top folder shared by every path, unless that folder is part of the repo itself (coach/, rides/).
 * @param {Map<string, Uint8Array>} files
 */
export function stripTop(files) {
  const tops = new Set([...files.keys()].map((p) => (p.includes('/') ? p.split('/')[0] : '')));
  if (tops.size !== 1 || tops.has('') || ['coach', 'rides', 'garage', 'workouts'].includes([...tops][0])) return files;
  const cut = [...tops][0].length + 1;
  return new Map([...files].map(([p, b]) => [p.slice(cut), b]));
}

/**
 * @typedef {object} ImportRide
 * @property {string} id
 * @property {string} text   the ride file exactly as in the repo (what is sent, and what the fingerprint is of)
 * @property {RideDoc} doc
 * @property {string} [print] SHA-256 hex of text (withPrints)
 */
/**
 * @typedef {object} DataSet What the zip brings.
 * @property {any} plan
 * @property {{ version: 1, workouts: Workout[] } | null} workouts
 * @property {any | null} mine        null when the repo has no workouts/mine.json (github.io had no Mine yet)
 * @property {string | null} notes
 * @property {ImportRide[]} rides     index.json's rides, in its order
 * @property {{ model: string, bytes: Uint8Array }[]} photos
 * @property {{ path: string, why: string }[]} skipped
 * @property {{ id: string, keys: string[] }[]} indexDiffers  rides whose index.json entry and file summary disagree
 */

/** @param {Map<string, Uint8Array>} files @param {string} path */
function jsonAt(files, path) {
  const b = files.get(path);
  if (!b) return undefined;
  try { return JSON.parse(dec.decode(b)); } catch { throw new Error(`${path} isn't valid JSON`); }
}

/** Keys whose values differ between two objects (sorted). */
const differingKeys = (a, b) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].filter((k) => !sameDoc(a?.[k], b?.[k])).sort();

/**
 * index.json's rides with their files, in its order; a missing or broken file is skipped with why.
 * @param {Map<string, Uint8Array>} files @param {any[]} index @param {{ path: string, why: string }[]} skipped @param {Set<string>} used
 */
function ridesFrom(files, index, skipped, used) {
  /** @type {ImportRide[]} */
  const rides = [];
  const indexDiffers = [];
  for (const entry of index) {
    const id = String(entry?.id || '');
    const path = `rides/${id.slice(0, 4)}/${id}.json`;
    const b = files.get(path);
    if (!b) { skipped.push({ path: `index.json: ${id}`, why: 'listed, but its ride file is missing' }); continue; }
    used.add(path);
    const text = dec.decode(b);
    let doc;
    try { doc = JSON.parse(text); } catch { skipped.push({ path, why: "isn't valid JSON" }); continue; }
    if (doc?.summary?.id !== id) { skipped.push({ path, why: `its summary.id is ${doc?.summary?.id ?? 'missing'}` }); continue; }
    const keys = differingKeys(entry, doc.summary);
    if (keys.length) indexDiffers.push({ id, keys });
    rides.push({ id, text, doc });
  }
  return { rides, indexDiffers };
}

/**
 * The bike photos (garage/<model>.webp) the server takes; the others skipped with why.
 * @param {Map<string, Uint8Array>} files @param {{ path: string, why: string }[]} skipped @param {Set<string>} used
 */
function photosFrom(files, skipped, used) {
  /** @type {{ model: string, bytes: Uint8Array }[]} */
  const photos = [];
  for (const [path, bytes] of files) {
    const m = path.match(/^garage\/([^/]+)\.webp$/);
    if (!m) continue;
    used.add(path);
    const why = !BIKE_MODELS[m[1]] ? 'not a bike model Rodillo knows' : !isWebp(bytes) ? 'not a WebP file' : bytes.length > PHOTO_BYTES ? `over ${PHOTO_BYTES / 1024} KB` : '';
    if (why) skipped.push({ path, why }); else photos.push({ model: m[1], bytes });
  }
  return photos;
}

/** Why a file nothing above used is left out. @param {string} path */
function skipWhy(path) {
  const rule = SKIP_RULES.find(([re]) => /** @type {RegExp} */ (re).test(path));
  if (rule) return /** @type {string} */ (rule[1]);
  return /^rides\//.test(path) ? "not in index.json (github.io doesn't show it)" : 'not something Rodillo stores';
}

/**
 * What the repo's files bring, and every file left out with why. Throws when this isn't rodillo-data.
 * @param {Map<string, Uint8Array>} files paths inside the repo (stripTop done)
 * @returns {DataSet}
 */
export function dataFromFiles(files) {
  const plan = jsonAt(files, 'coach/plan.json');
  const index = jsonAt(files, 'index.json');
  if (!isObj(plan) || !Array.isArray(index?.rides)) throw new Error("This doesn't look like rodillo-data: coach/plan.json and index.json are needed.");
  /** @type {{ path: string, why: string }[]} */
  const skipped = [];
  const used = new Set(['coach/plan.json', 'index.json', 'coach/workouts.json', MINE_PATH, 'coach/PROGRAM.md']);
  const { rides, indexDiffers } = ridesFrom(files, index.rides, skipped, used);
  const photos = photosFrom(files, skipped, used);
  for (const path of [...files.keys()].sort()) if (!used.has(path)) skipped.push({ path, why: skipWhy(path) });
  const workouts = jsonAt(files, 'coach/workouts.json');
  const mine = jsonAt(files, MINE_PATH);
  return {
    plan,
    workouts: isObj(workouts) && Array.isArray(workouts.workouts) ? workouts : null,
    mine: isObj(mine) && Array.isArray(mine.workouts) ? mine : null,
    notes: files.has('coach/PROGRAM.md') ? dec.decode(files.get('coach/PROGRAM.md')) : null,
    rides, photos, skipped, indexDiffers,
  };
}

/** SHA-256 hex of a text (the import's fingerprint of a ride file). @param {string} text */
export async function fingerprint(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** The data set with every ride's fingerprint. @param {DataSet} data @returns {Promise<DataSet>} */
export async function withPrints(data) {
  const rides = await Promise.all(data.rides.map(async (r) => ({ ...r, print: r.print || await fingerprint(r.text) })));
  return { ...data, rides };
}

/**
 * The plan as the account will store it: the repo's coach/plan.json exactly (days, notes, optional, maxMinutes,
 * daily, ftp and its fields, settings and settingsSetAt, anything else the coach keeps there), with:
 * - no `setup: 'new'` and no `starter` (a starter block picked on the account is replaced, not merged);
 * - `settings.setup = 'done'`, so first-run never shows;
 * - github.io's old defaults written out where the plan relied on them: plan.ftp 200, riderKg 77, the two Canyons in
 *   the garage (settings.garage null meant them on github.io; on `launch` it means none).
 * A filled value's time is the one the account already has when its value is the same (so a second run changes
 * nothing), else `now`, newer than anything a device may still hold. Pure.
 * @param {any} src the repo's plan @param {any} server the account's plan (null before the first write) @param {string} now ISO time
 * @returns {{ plan: any, filled: string[] }}
 */
export function importPlan(src, server, now) {
  const p = clone(src);
  delete p.setup;
  delete p.starter;
  p.settings = { ...(p.settings || {}) };
  p.settingsSetAt = { ...(p.settingsSetAt || {}) };
  /** @type {[string, any][]} */
  const fills = [];
  if (p.ftp == null) fills.push(['ftp', GITHUB_IO_DEFAULTS.ftp]);
  if (p.settings.riderKg == null) fills.push(['riderKg', GITHUB_IO_DEFAULTS.riderKg]);
  if (!Array.isArray(p.settings.garage)) fills.push(['garage', githubIoGarage()]);
  if (p.settings.setup !== 'done') fills.push(['setup', 'done']);
  for (const [k, v] of fills) {
    if (k === 'ftp') {
      p.ftp = v;
      p.ftpSetAt = server?.ftp === v && server?.ftpSetAt ? server.ftpSetAt : now;
      continue;
    }
    p.settings[k] = v;
    const had = server?.settings && sameDoc(server.settings[k], v) && server.settingsSetAt?.[k];
    p.settingsSetAt[k] = had || now;
  }
  return { plan: p, filled: fills.map(([k]) => k) };
}

/**
 * Mine as the account will store it: the repo's workouts/mine.json (or an empty Mine when the repo has none), with the
 * account's workouts that aren't in it removed, or kept when `keep` (the admin said not to remove). A removed workout
 * gets a tombstone in `deleted` so a device's cached copy doesn't bring it back; tombstones already on the account
 * stay (so a second run changes nothing). Pure.
 * @param {any} src @param {any} server @param {string} now @param {boolean} [keep]
 * @returns {{ doc: any, removed: string[] }}
 */
export function importMine(src, server, now, keep = false) {
  const doc = src ? clone(src) : emptyMine();
  doc.deleted = { ...(doc.deleted || {}) };
  const ids = new Set(doc.workouts.map((w) => w.id));
  const extra = (server?.workouts || []).filter((w) => w?.id && !ids.has(w.id));
  if (keep) doc.workouts.push(...clone(extra));
  else for (const w of extra) doc.deleted[w.id] = now;
  for (const [id, at] of Object.entries(server?.deleted || {})) if (!ids.has(id) && !(id in doc.deleted) && !(keep && extra.some((w) => w.id === id))) doc.deleted[id] = at;
  return { doc, removed: extra.map((w) => w.id) };
}

/**
 * @typedef {object} ServerState What the account holds before the import.
 * @property {any} plan @property {any} workouts @property {any} mine @property {string | null} notes
 * @property {Record<string, string | null>} prints every ride id on the account, with the import's fingerprint
 * @property {Record<string, string | null>} photos model -> the photo as base64, or null
 */
/**
 * @typedef {object} ImportPlan What would change.
 * @property {ImportRide[]} add       rides not on the account
 * @property {ImportRide[]} update    rides whose file changed since the import last sent it (or the app saved it since)
 * @property {number} same
 * @property {string[]} remove        rides on the account that aren't in the zip
 * @property {{ doc: any, filled: string[], changed: boolean }} plan
 * @property {{ doc: any, changed: boolean } | null} workouts   null: the zip has none, the account's stay
 * @property {{ doc: any, removed: string[], changed: boolean }} mine
 * @property {{ text: string, changed: boolean } | null} notes
 * @property {{ model: string, bytes: Uint8Array, state: 'add' | 'update' | 'same' }[]} photos
 */

/** @param {Uint8Array} bytes */
export function base64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * What the import would change on this account. Pure.
 * @param {DataSet} data (withPrints done) @param {ServerState} server @param {string} now
 * @param {{ keepMine?: boolean }} [o]
 * @returns {ImportPlan}
 */
export function planImport(data, server, now, { keepMine = false } = {}) {
  const add = [], update = [];
  let same = 0;
  const inZip = new Set();
  for (const r of data.rides) {
    inZip.add(r.id);
    if (!(r.id in server.prints)) add.push(r);
    else if (server.prints[r.id] !== r.print) update.push(r);
    else same++;
  }
  const remove = Object.keys(server.prints).filter((id) => !inZip.has(id)).sort();
  const plan = importPlan(data.plan, server.plan, now);
  const mine = importMine(data.mine, server.mine, now, keepMine);
  return {
    add, update, same, remove,
    plan: { doc: plan.plan, filled: plan.filled, changed: !sameDoc(plan.plan, server.plan) },
    workouts: data.workouts ? { doc: data.workouts, changed: !sameDoc(data.workouts, server.workouts) } : null,
    mine: { ...mine, changed: !sameDoc(mine.doc, server.mine) },
    notes: data.notes != null ? { text: data.notes, changed: data.notes !== server.notes } : null,
    photos: data.photos.map((p) => {
      const had = server.photos[p.model];
      return { ...p, state: had == null ? 'add' : had === base64(p.bytes) ? 'same' : 'update' };
    }),
  };
}

/** Whether the import has anything to do. @param {ImportPlan} p */
export const importChanges = (p) => p.add.length + p.update.length + p.remove.length > 0 || p.plan.changed || !!p.workouts?.changed
  || p.mine.changed || !!p.notes?.changed || p.photos.some((x) => x.state !== 'same');

/**
 * The library checkPlan() needs: the public workouts, the coach's (replacing a public one with the same id) and the
 * rider's own (only ids nobody else has), as tools/daily.mjs builds it.
 * @param {Workout[]} base @param {Workout[]} coach @param {Workout[]} mine
 */
export function libraryMap(base, coach, mine) {
  const lib = new Map(base.map((w) => [w.id, w]));
  for (const w of coach) lib.set(w.id, w);
  for (const w of mine) if (!lib.has(w.id)) lib.set(w.id, w);
  return lib;
}

/**
 * @typedef {object} ImportReport
 * @property {boolean} nothing   nothing to change: nothing was written
 * @property {boolean} cancelled the admin said no
 * @property {string[]} added @property {string[]} updated @property {string[]} removed
 * @property {string[]} kept      rides not in the zip, kept because the admin said not to remove
 * @property {number} same
 * @property {{ id: string, why: string }[]} refused  rides the server refused
 * @property {Record<string, 'replaced' | 'same' | 'not in the zip'>} docs  plan, workouts, mine, notes
 * @property {string[]} mineRemoved @property {string[]} filled
 * @property {Record<string, string>} photos model -> added | updated | same
 * @property {{ path: string, why: string }[]} skipped
 * @property {{ id: string, keys: string[] }[]} indexDiffers
 * @property {string[]} check  checkPlan()'s findings on the stored plan (empty = Plan OK)
 */

/**
 * The account as the import sees it (GETs only, plus the admin's fingerprints).
 * @param {any} api ApiSync @param {DataSet} data
 * @returns {Promise<ServerState>}
 */
export async function readServer(api, data) {
  const [plan, workouts, mine, notes, prints] = await Promise.all([
    api.getJson(PLAN_PATH), api.getJson(WORKOUTS_PATH), api.getJson(MINE_PATH), api.getJson(NOTES_PATH), api.importPrints(),
  ]);
  /** @type {Record<string, string | null>} */
  const photos = {};
  for (const p of data.photos) photos[p.model] = ((await api.photo(p.model)) || '').replace(/^data:[^,]*,/, '') || null;
  return { plan: plan?.json ?? null, workouts: workouts?.json ?? null, mine: mine?.json ?? null, notes: typeof notes?.json === 'string' ? notes.json : null, prints, photos };
}

/**
 * Saves rides with their fingerprints in as few requests as the limits allow. A save the server refuses (a ride it
 * can't take: 400 bad_ride) is sent again one ride at a time, so the others still go and the refused ones are named.
 * @param {any} api @param {ImportRide[]} list @param {(done: number, total: number) => void} onProgress
 * @returns {Promise<{ saved: string[], refused: { id: string, why: string }[] }>}
 */
export async function saveRides(api, list, onProgress) {
  if (!list.length) return { saved: [], refused: [] };
  try {
    await api.importRides(list.map((r) => r.text), list.map((r) => r.print), onProgress);
    return { saved: list.map((r) => r.id), refused: [] };
  } catch (e) {
    if (e.status !== 400) throw e;
  }
  const saved = [], refused = [];
  for (const [i, r] of list.entries()) {
    try { await api.importRides([r.text], [r.print]); saved.push(r.id); } catch (e) {
      if (e.status !== 400) throw e;
      refused.push({ id: r.id, why: e.body?.why || e.body?.error || e.message });
    }
    onProgress(i + 1, list.length);
  }
  return { saved, refused };
}

/**
 * Runs the import against the account: reads it, works out what changes, asks (`confirm` gets the plan and answers
 * whether to go and whether to remove what isn't in the zip), writes, then runs checkPlan() on the stored plan.
 * Docs are written read-modify-write: a 409 (a device or the coach wrote in between) works the doc out again from the
 * newer one. Re-running sends only what changed.
 * @param {any} api ApiSync (the admin's session)
 * @param {DataSet} data dataFromFiles()
 * @param {object} o
 * @param {(p: ImportPlan) => Promise<{ go: boolean, remove: boolean }>} o.confirm
 * @param {Workout[]} [o.library] the public workouts (workouts/index.json), for the plan check
 * @param {() => string} [o.now] ISO time
 * @param {(what: string) => void} [o.onProgress]
 * @returns {Promise<ImportReport>}
 */
export async function runImport(api, data, { confirm, library = [], now = () => new Date().toISOString(), onProgress = () => {} }) {
  onProgress('Reading the zip...');
  const d = await withPrints(data);
  onProgress('Reading your account...');
  const server = await readServer(api, d);
  const at = now();
  const first = planImport(d, server, at);
  /** @type {ImportReport} */
  const report = {
    nothing: false, cancelled: false, added: [], updated: [], removed: [], kept: [], same: first.same, refused: [],
    docs: {}, mineRemoved: [], filled: first.plan.filled, photos: {}, skipped: d.skipped, indexDiffers: d.indexDiffers, check: [],
  };
  if (!importChanges(first)) report.nothing = true;
  else {
    const answer = await confirm(first);
    if (!answer.go) return { ...report, cancelled: true };
    await writeAll(api, d, server, first, answer.remove, at, report, onProgress);
  }
  onProgress('Checking the plan...');
  const [plan, workouts, mine] = await Promise.all([api.getJson(PLAN_PATH), api.getJson(WORKOUTS_PATH), api.getJson(MINE_PATH)]);
  const coach = workouts?.json?.workouts || [];
  report.check = checkPlan(plan?.json || {}, libraryMap(library, coach, mine?.json?.workouts || []), coach);
  return report;
}

/** The writes, in an order that never leaves the plan pointing at a workout that isn't there yet. */
async function writeAll(api, d, server, p, remove, at, report, onProgress) {
  const send = [...p.add, ...p.update];
  const res = await saveRides(api, send, (a, b) => onProgress(`Saving ride ${a} of ${b}...`));
  const savedSet = new Set(res.saved);
  report.added = p.add.filter((r) => savedSet.has(r.id)).map((r) => r.id);
  report.updated = p.update.filter((r) => savedSet.has(r.id)).map((r) => r.id);
  report.refused = res.refused;
  if (p.remove.length && remove) {
    onProgress(`Removing ${p.remove.length} ride${p.remove.length > 1 ? 's' : ''}...`);
    for (let i = 0; i < p.remove.length; i += DELETE_CHUNK) await api.deleteRides(p.remove.slice(i, i + DELETE_CHUNK));
    report.removed = p.remove;
  } else report.kept = p.remove;
  onProgress('Saving workouts, Mine, notes and the plan...');
  report.docs.workouts = !p.workouts ? 'not in the zip' : p.workouts.changed ? 'replaced' : 'same';
  if (p.workouts?.changed) await replaceDoc(api, WORKOUTS_PATH, () => clone(d.workouts));
  // Mine: the zip's, with the account's other workouts removed, or kept when the admin said not to remove
  const keep = !remove;
  const mine = keep ? importMine(d.mine, server.mine, at, true) : p.mine;
  report.mineRemoved = keep ? [] : p.mine.removed;
  report.docs.mine = sameDoc(mine.doc, server.mine) ? 'same' : 'replaced';
  if (report.docs.mine === 'replaced') await replaceDoc(api, MINE_PATH, (cur) => importMine(d.mine, cur, at, keep).doc);
  report.docs.notes = !p.notes ? 'not in the zip' : p.notes.changed ? 'replaced' : 'same';
  if (p.notes?.changed) await api.updateText(NOTES_PATH, () => d.notes);
  report.docs.plan = p.plan.changed ? 'replaced' : 'same';
  if (p.plan.changed) await replaceDoc(api, PLAN_PATH, (cur) => importPlan(d.plan, cur, at).plan);
  for (const ph of p.photos) {
    if (ph.state !== 'same') await api.putPhoto(ph.model, ph.bytes);
    report.photos[ph.model] = ph.state === 'add' ? 'added' : ph.state === 'update' ? 'updated' : 'same';
  }
}

/**
 * Replaces a JSON doc with `make(current)`, read-modify-write: a 409 runs `make` again on the newer doc.
 * @param {any} api @param {string} path @param {(cur: any) => any} make
 */
async function replaceDoc(api, path, make) {
  await api.updateJson(path, (doc) => {
    const next = make(Object.keys(doc).length ? clone(doc) : null);
    for (const k of Object.keys(doc)) delete doc[k];
    Object.assign(doc, next);
  }, 'rodillo-data import', () => ({}));
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * What the questions show before anything is written. Pure.
 * @param {ImportPlan} p
 */
export function planLines(p) {
  const docs = [['Plan', p.plan.changed], ['Coach workouts', p.workouts?.changed], ['Mine', p.mine.changed], ['Coach notes', p.notes?.changed]]
    .filter(([, c]) => c).map(([n]) => n);
  const photos = p.photos.filter((x) => x.state !== 'same').map((x) => BIKE_MODELS[x.model]?.name || x.model);
  return [
    `Rides: ${p.add.length} to add, ${p.update.length} changed, ${p.same} already there${p.remove.length ? `, ${p.remove.length} on the account but not in the zip` : ''}.`,
    docs.length ? `Replaced with the zip's: ${docs.join(', ')}.` : 'Plan, workouts, Mine and notes already match.',
    p.plan.changed && p.plan.filled.length ? `Written into the plan: ${p.plan.filled.map(fillName).join(', ')}.` : '',
    photos.length ? `Bike photos: ${photos.join(', ')}.` : '',
    p.mine.removed.length ? `Mine workouts not in the zip: ${p.mine.removed.join(', ')}.` : '',
  ].filter(Boolean);
}

/** @param {string} k */
const fillName = (k) => ({ ftp: `FTP ${GITHUB_IO_DEFAULTS.ftp} W`, riderKg: `weight ${GITHUB_IO_DEFAULTS.riderKg} kg`, garage: 'the two Canyons in the garage', setup: 'first-run done' })[k] || k;

/**
 * The report in plain words, one line per part. Pure.
 * @param {ImportReport} r
 * @returns {string[]}
 */
export function reportLines(r) {
  if (r.cancelled) return ['Nothing was changed.'];
  // a folder with several skipped files is one line (whoop/, 2 files); a single file keeps its own path
  const folderOf = (path) => (/^[^/]+\//.test(path) && !/^(rides|garage)\//.test(path) ? `${path.split('/')[0]}/` : path);
  const count = new Map();
  for (const s of r.skipped) count.set(folderOf(s.path), (count.get(folderOf(s.path)) || 0) + 1);
  const groups = new Map();
  for (const s of r.skipped) {
    const key = count.get(folderOf(s.path)) > 1 ? folderOf(s.path) : s.path;
    const g = groups.get(key) || { n: 0, why: s.why };
    g.n++;
    groups.set(key, g);
  }
  const docs = Object.entries(r.docs).filter(([, v]) => v === 'replaced').map(([k]) => ({ plan: 'plan', workouts: 'coach workouts', mine: 'Mine', notes: 'coach notes' })[k]);
  const photos = Object.entries(r.photos).filter(([, v]) => v !== 'same').map(([m, v]) => `${BIKE_MODELS[m]?.name || m} ${v}`);
  return [
    r.nothing ? 'Nothing to change: the account already matches the zip.'
      : `Rides: ${r.added.length} added, ${r.updated.length} updated, ${r.removed.length} removed, ${r.same} unchanged.`,
    r.kept.length ? `Kept (not in the zip, you chose to keep them): ${r.kept.join(', ')}.` : '',
    r.refused.length ? `Refused by the server: ${r.refused.map((x) => `${x.id} (${x.why})`).join('; ')}.` : '',
    !r.nothing ? (docs.length ? `Replaced: ${docs.join(', ')}.` : 'Plan, workouts, Mine and notes were already the same.') : '',
    r.mineRemoved.length ? `Mine workouts removed: ${r.mineRemoved.join(', ')}.` : '',
    !r.nothing && r.docs.plan === 'replaced' && r.filled.length ? `Written into the plan: ${r.filled.map(fillName).join(', ')}.` : '',
    photos.length ? `Bike photos: ${photos.join(', ')}.` : '',
    r.indexDiffers.length ? `index.json and the ride file disagree (the account uses the file): ${r.indexDiffers.map((x) => `${x.id} (${x.keys.join(', ')})`).join('; ')}.` : '',
    r.check.length ? `Plan check: ${plural(r.check.length, 'problem')}: ${r.check.join('; ')}.` : 'Plan check: OK.',
    groups.size ? `Skipped: ${[...groups].map(([k, g]) => `${k}${g.n > 1 ? ` (${g.n} files)` : ''}: ${g.why}`).join('; ')}.` : '',
  ].filter(Boolean);
}
