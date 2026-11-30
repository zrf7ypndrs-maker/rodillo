// @ts-check
// Rides on save (POST /api/rides/save): check each ride file, work out its summary on the server, serialize it for
// R2 and the index. Pure: no D1, no R2. The power numbers come from the app's own js/stats.js and js/zones.js with
// the same formulas as buildRide(), so the server's numbers are the app's numbers exactly (test/worker.mjs compares
// them on the same ride).
import { bests, normalizedPower, timeInZones } from '../../js/stats.js';
import { LIMITS, MAX_SAMPLES } from './limits.js';

/** @typedef {import('./types.js').RideDoc} RideDoc */
/** @typedef {import('./types.js').RideSummary} RideSummary */
/** @typedef {import('./types.js').PreparedRide} PreparedRide */
/** @typedef {import('./types.js').Limits} Limits */

/** rideIdFor()'s 'YYYY-MM-DDTHHMM', plus a short suffix for ids made elsewhere. Safe inside an R2 key. */
export const RIDE_ID = /^\d{4}-\d{2}-\d{2}T\d{4}[0-9A-Za-z_-]{0,24}$/;

const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const finite = (x) => typeof x === 'number' && Number.isFinite(x);

/**
 * The power fields of a summary, from a 1 Hz power stream at the ride's FTP: buildRide()'s formulas, line for line
 * (durSec is the number of samples, IF = NP / FTP, TSS = hours x IF squared x 100).
 * @param {number[]} power @param {number[] | undefined} hr @param {number} ftp
 */
export function powerSummary(power, hr, ftp) {
  const durSec = power.length;
  let sum = 0;
  for (const p of power) sum += p;
  const np = normalizedPower(power);
  const IF = np / ftp;
  const hrs = (hr || []).filter(Boolean);
  let hrSum = 0;
  for (const h of hrs) hrSum += h;
  return {
    durSec,
    kj: Math.round(sum / 1000),
    avgP: Math.round(durSec ? sum / durSec : 0),
    np,
    if: Math.round(IF * 100) / 100,
    tss: Math.round((durSec / 3600) * IF * IF * 100),
    ef: hrs.length ? Math.round((np / (hrSum / hrs.length)) * 100) / 100 : null,
    bests: bests(power),
    zones: timeInZones(power, ftp),
  };
}

/** What a heart-rate-only ride (an import without power) gets: no power numbers, the client's HR-based TSS. */
const NO_POWER = Object.freeze({ kj: null, avgP: null, np: null, if: null, ef: null, bests: {}, zones: null });

/**
 * The summary the server stores for a ride: the client's, with every power number worked out again.
 * @param {RideDoc} doc a ride that passed checkRide()
 * @returns {RideSummary}
 */
export function serverSummary(doc) {
  const s = doc.summary;
  const power = doc.streams?.power;
  if (Array.isArray(power)) return { ...s, ...powerSummary(power, doc.streams.hr, s.ftp) };
  return { ...s, ...NO_POWER, tssFrom: 'hr' };
}

/** @param {unknown} power */
function powerProblem(power) {
  if (!Array.isArray(power)) return 'streams.power must be a list of watts';
  if (!power.length || power.length > MAX_SAMPLES) return `streams.power must have 1 to ${MAX_SAMPLES} samples`;
  for (const w of power) if (!(typeof w === 'number' && w >= 0 && w <= 5000)) return 'streams.power must be watts from 0 to 5000';
  return null;
}

/**
 * Why a ride file can't be saved, or null when it can.
 * @param {unknown} doc
 * @returns {string | null}
 */
export function checkRide(doc) {
  if (!isObj(doc)) return 'a ride is an object';
  const d = /** @type {Record<string, any>} */ (doc);
  const s = d.summary;
  if (!isObj(s)) return 'summary missing';
  if (typeof s.id !== 'string' || !RIDE_ID.test(s.id)) return 'summary.id must look like 2026-11-10T1832';
  if (typeof s.start !== 'string' || !Number.isFinite(Date.parse(s.start))) return 'summary.start must be a date';
  if (s.name != null && (typeof s.name !== 'string' || s.name.length > 200)) return 'summary.name must be text up to 200 characters';
  if (d.streams != null && !isObj(d.streams)) return 'streams must be an object';
  const power = d.streams?.power;
  if (power === undefined) return finite(s.tss) && s.tss >= 0 && s.tss <= 10000 ? null : 'a ride without power needs summary.tss';
  if (!finite(s.ftp) || s.ftp < 30 || s.ftp > 1000) return 'summary.ftp must be 30 to 1000 W';
  return powerProblem(power);
}

/** An import fingerprint (launch session 7): SHA-256 hex of the ride file's text, as the admin's import sends it. */
export const PRINT = /^[0-9a-f]{64}$/;

/**
 * Checks and summarizes a save's body. All or nothing: one bad ride refuses the batch. A ride id sent twice is
 * saved once (the last copy, as a second save would). Sizes count JSON characters.
 * With `prints` (the admin's import, POST /api/import/rides) the body also carries `prints`, one fingerprint per ride
 * in the same order, and each prepared ride keeps its own; without it every ride's print is null.
 * @param {string} text the request body
 * @param {Limits} [limits]
 * @param {{ prints?: boolean }} [o]
 * @returns {{ rides: PreparedRide[] } | { status: number, error: string, at?: number, why?: string }}
 */
export function prepareRides(text, limits = LIMITS, { prints = false } = {}) {
  let body;
  try { body = JSON.parse(text); } catch { return { status: 400, error: 'bad_request', why: 'not JSON' }; }
  const list = body?.rides;
  if (!Array.isArray(list) || !list.length) return { status: 400, error: 'bad_request', why: 'rides: a list of ride files' };
  if (list.length > limits.batchRides) return { status: 413, error: 'too_large', why: `at most ${limits.batchRides} rides per save` };
  if (list.length > 1 && text.length > limits.batchBytes) return { status: 413, error: 'too_large', why: `more than one ride: at most ${limits.batchBytes} characters per save` };
  const pr = prints ? body.prints : null;
  if (prints && !(Array.isArray(pr) && pr.length === list.length && pr.every((p) => typeof p === 'string' && PRINT.test(p)))) {
    return { status: 400, error: 'bad_request', why: 'prints: one SHA-256 hex per ride' };
  }
  /** @type {Map<string, PreparedRide>} */
  const out = new Map();
  for (let i = 0; i < list.length; i++) {
    const why = checkRide(list[i]);
    if (why) return { status: 400, error: 'bad_ride', at: i, why };
    const doc = /** @type {RideDoc} */ (list[i]);
    const summary = serverSummary(doc);
    const file = JSON.stringify({ ...doc, summary });
    if (file.length > limits.rideBytes) return { status: 413, error: 'too_large', at: i, why: `a ride file is at most ${limits.rideBytes} characters` };
    out.delete(summary.id);
    out.set(summary.id, {
      id: summary.id,
      startedAt: Date.parse(summary.start),
      durationS: Math.round(summary.durSec || 0),
      tss: finite(summary.tss) ? summary.tss : null,
      file,
      summary: JSON.stringify(summary),
      print: pr ? pr[i] : null,
    });
  }
  return { rides: [...out.values()] };
}
