// @ts-check
// Export my data and Delete my account (launch session 6, Settings > Account). The parts here have no DOM: what goes in
// the export and how it's gathered (`collectExport`, through the app's API client, so it costs the server only reads),
// the zip itself (js/zip.js), and the typed confirmation. js/settings.js has the buttons; app.js forgets the browser.
// Tested in test/account.mjs against test/fake-api.mjs.
import { encodeActivity } from './fit.js';
import { samplesFromDoc } from './ridepage.js';
import { PLAN_PATH, WORKOUTS_PATH, NOTES_PATH, MINE_PATH } from './api-sync.js';
import { zip, deflateRaw } from './zip.js';

/** @typedef {import('./types.js').RideDoc} RideDoc */
/** @typedef {import('./zip.js').ZipEntry} ZipEntry */

/**
 * @typedef {object} Connection An AI app connected through Rodillo's MCP server (GET /api/connections, launch session 8).
 * @property {string} id
 * @property {string} name   the app's name, as it registered (Claude, ChatGPT, Gemini, ...)
 * @property {number} connectedAt  Unix ms
 * @property {number | null} usedAt  Unix ms of its last tool call (to the hour), null before the first
 */

/** A day for people: "Dec 1" (with the year when it isn't this year's). @param {number} ms @param {number} now */
const shortDay = (ms, now) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(new Date(ms).getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });

/**
 * One connected AI app as Settings > Account lists it: its name, and "Connected Dec 1 · used today". Pure.
 * @param {Connection} c @param {number} now
 */
export function connectionLine(c, now) {
  const day = (ms) => { const k = (x) => new Date(x).toDateString(); return k(ms) === k(now) ? 'today' : k(ms) === k(now - 86_400_000) ? 'yesterday' : shortDay(ms, now); };
  return { name: c.name || 'An AI app', sub: `Connected ${shortDay(c.connectedAt, now)} · ${c.usedAt ? `used ${day(c.usedAt)}` : 'not used yet'}` };
}

/** What Delete my account asks the rider to type. */
export const DELETE_WORD = 'DELETE';
/** Ride files fetched at once while exporting (each is one GET). */
export const EXPORT_PARALLEL = 4;

/** A typed confirmation: the word, any case, spaces around it ignored. @param {unknown} value @param {string} word */
export const typedMatches = (value, word) => !!word && String(value ?? '').trim().toLowerCase() === word.trim().toLowerCase();

/** A file size for people: "820 KB" under 1 MB (at least 1 KB), "3.4 MB" from there. @param {number} bytes */
export const sizeText = (bytes) => (bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`);

/** The zip's name and its one top folder. @param {string} today a day key */
export const exportName = (today) => `rodillo-export-${today}`;

/** The README at the top of the export: what each file is. */
export function exportReadme({ email = '', today = '', rides = 0, fits = 0 } = {}) {
  return [
    `Rodillo export${email ? ` for ${email}` : ''}, ${today}`,
    '',
    'Everything your Rodillo account holds, in plain files:',
    '- plan.json: your training plan, with your FTP and settings inside it (as Rodillo stores it)',
    '- settings.json: your settings as this browser had them when you exported',
    '- coach-notes.md: the coach notes (your rules, the block, the change log)',
    '- coach-workouts.json: workouts made for you by a coach',
    '- my-workouts.json: workouts you built in the app',
    '- rides.json: the ride list (one summary per ride)',
    `- rides/: every ride as Rodillo saved it, ${rides} file${rides === 1 ? '' : 's'}`,
    `- fit/: the same rides as FIT files for Garmin Connect, Strava and others, ${fits} file${fits === 1 ? '' : 's'} (rides without recorded data have none)`,
    '',
    'Bike photos are not included.',
    '',
  ].join('\n');
}

/**
 * A ride's two files: the ride as saved, and a FIT file when it has recorded streams. Pure.
 * @param {RideDoc} doc @param {string} folder
 * @returns {ZipEntry[]}
 */
export function rideEntries(doc, folder) {
  const id = String(doc.summary.id).replace(/[^\w.-]/g, '_');
  /** @type {ZipEntry[]} */
  const out = [{ name: `${folder}/rides/${id}.json`, data: JSON.stringify(doc) }];
  const samples = samplesFromDoc(doc);
  if (samples.length) {
    try { out.push({ name: `${folder}/fit/${id}.fit`, data: encodeActivity(samples, doc.laps, { tss: doc.summary.tss ?? undefined }) }); } catch { /* no FIT for it */ }
  }
  return out;
}

/**
 * Everything the account holds, read through the API client (GETs only), as zip entries under one folder.
 * @param {{ getJson: (path: string) => Promise<{ json: any } | null>, fetchIndex: () => Promise<any[]> }} gh
 * @param {{ settings: object, today: string, email?: string, onProgress?: (done: number, total: number) => void }} o
 * @returns {Promise<ZipEntry[]>}
 */
export async function collectExport(gh, { settings, today, email = '', onProgress = () => {} }) {
  const folder = exportName(today);
  const [plan, workouts, mine, notes, index] = await Promise.all([
    gh.getJson(PLAN_PATH), gh.getJson(WORKOUTS_PATH), gh.getJson(MINE_PATH), gh.getJson(NOTES_PATH), gh.fetchIndex(),
  ]);
  const list = index || [];
  /** @type {ZipEntry[]} */
  const rideFiles = [];
  let done = 0, fits = 0;
  onProgress(0, list.length);
  for (let i = 0; i < list.length; i += EXPORT_PARALLEL) {
    const got = await Promise.all(list.slice(i, i + EXPORT_PARALLEL).map((r) => gh.getJson(`rides/${String(r.id).slice(0, 4)}/${r.id}.json`)));
    for (const g of got) {
      if (g?.json?.summary) { const e = rideEntries(g.json, folder); fits += e.length - 1; rideFiles.push(...e); }
      onProgress(++done, list.length);
    }
  }
  const json = (x) => JSON.stringify(x ?? null, null, 2);
  return [
    { name: `${folder}/README.txt`, data: exportReadme({ email, today, rides: rideFiles.length - fits, fits }) },
    { name: `${folder}/plan.json`, data: json(plan?.json) },
    { name: `${folder}/settings.json`, data: json(settings) },
    { name: `${folder}/coach-notes.md`, data: typeof notes?.json === 'string' ? notes.json : '' },
    { name: `${folder}/coach-workouts.json`, data: json(workouts?.json ?? { version: 1, workouts: [] }) },
    { name: `${folder}/my-workouts.json`, data: json(mine?.json ?? { version: 1, workouts: [], deleted: {} }) },
    { name: `${folder}/rides.json`, data: json({ version: 1, rides: list }) },
    ...rideFiles,
  ];
}

/**
 * The zip for these entries, each deflated where the platform can (CompressionStream) and it helps.
 * @param {ZipEntry[]} entries @param {Date} [at]
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function exportZip(entries, at = new Date()) {
  const packed = [];
  for (const e of entries) packed.push({ ...e, deflated: (await deflateRaw(e.data)) ?? undefined });
  return zip(packed, at);
}

/**
 * Words for a refused delete (the server's error code). Pure.
 * @param {{ status?: number, body?: { error?: string } | null }} e
 */
export function deleteError(e) {
  const code = e?.body?.error;
  if (code === 'admin_account') return "The admin account can't be deleted from the app.";
  if (e?.status === 401) return 'Your session ended. Sign in again, then delete.';
  if (code === 'confirm') return `Type ${DELETE_WORD} to confirm.`;
  return "Couldn't delete your account. Check your connection and try again.";
}
