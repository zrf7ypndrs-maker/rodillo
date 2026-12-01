// Parity check for the rodillo-data import (launch session 7): the github.io app's numbers against rodillo.app's,
// worked out with the app's own functions on each side's data, so a difference is exact, not by eye.
//
//   node tools/parity.mjs <rodillo-data dir or GitHub zip> <rodillo.app export zip> [--today YYYY-MM-DD]
//
// github.io side: rodillo-data (index.json, coach/plan.json, coach/workouts.json, workouts/mine.json, PROGRAM.md).
// rodillo.app side: Settings > Account > Export my data (rides.json, plan.json, coach-workouts.json, my-workouts.json,
// coach-notes.md). Compared: ride count, ids and every summary; Training's Fitness, Fatigue and Form today; the weekly
// load chart (12 weeks); the power curve (90 days and all time); the FTP estimates; Today and the next 6 days; Calendar
// for December 2026; every setting as each app sees it (defaults included); the garage; Mine; coach workouts; notes.
// Bike photos aren't in the export: the import's second run compares them (it reports "Nothing to change").
// Exit code 0 when everything matches or differs only where the import means it to (listed as "expected").
import fs from 'node:fs';
import { dayEntries, dayValue } from '../js/planday.js';
import path from 'node:path';
import { loadSeries, loadNow, weekly, powerCurve, ftpEstimate } from '../js/stats.js';
import { dkey, dayDate, addDays } from '../js/dates.js';
import { DEFAULT_SETTINGS } from '../js/engine/session.js';
import { garageOf, currentBike } from '../js/engine/garage.js';
import { openDataZip, stripTop, stable, sameDoc, GITHUB_IO_DEFAULTS, githubIoGarage } from '../js/dataimport.js';

/**
 * @typedef {object} Side One app's data.
 * @property {any} plan @property {any[]} workouts coach workouts @property {any[]} mine the rider's own workouts
 * @property {string} notes @property {any[]} rides ride summaries (the index)
 */

const dec = new TextDecoder();
const json = (files, p) => (files.has(p) ? JSON.parse(dec.decode(files.get(p))) : null);

/**
 * A side from its files: rodillo-data's layout, or an export's (rodillo-export-<day>/ with rides.json). Pure.
 * @param {Map<string, Uint8Array>} files paths with the top folder taken off
 * @returns {{ kind: 'rodillo-data' | 'export', side: Side }}
 */
export function sideFromFiles(files) {
  if (files.has('rides.json') && files.has('plan.json')) {
    return { kind: 'export', side: {
      plan: json(files, 'plan.json'), workouts: json(files, 'coach-workouts.json')?.workouts || [], mine: json(files, 'my-workouts.json')?.workouts || [],
      notes: files.has('coach-notes.md') ? dec.decode(files.get('coach-notes.md')) : '', rides: json(files, 'rides.json')?.rides || [],
    } };
  }
  if (!files.has('index.json')) throw new Error('Neither rodillo-data (index.json) nor a Rodillo export (rides.json)');
  return { kind: 'rodillo-data', side: {
    plan: json(files, 'coach/plan.json'), workouts: json(files, 'coach/workouts.json')?.workouts || [], mine: json(files, 'workouts/mine.json')?.workouts || [],
    notes: files.has('coach/PROGRAM.md') ? dec.decode(files.get('coach/PROGRAM.md')) : '', rides: json(files, 'index.json')?.rides || [],
  } };
}

/** Every setting as an app shows it: its defaults, then the plan's values; FTP from plan.ftp. */
function effectiveSettings(plan, github) {
  const s = { ...DEFAULT_SETTINGS, ...(github ? GITHUB_IO_DEFAULTS : {}), ...(plan?.settings || {}) };
  if (plan?.ftp != null) s.ftp = plan.ftp;
  // github.io: garage null was the built-in two; on rodillo.app null means none
  s.garage = github && !Array.isArray(s.garage) ? githubIoGarage() : garageOf(s);
  return s;
}

/** The plan's view of one day. */
const dayView = (plan, k) => ({ day: dayValue(dayEntries(plan?.days?.[k])) ?? null, // a list or one entry, as stored (launch session 9)
  note: plan?.notes?.[k] ?? null, optional: (plan?.optional || []).includes(k), daily: plan?.daily?.[k] ?? null });

/** Plan keys the import writes on purpose (js/dataimport.js importPlan): differences there are expected. */
const EXPECTED_PLAN = /^(settings\.(setup|garage)|settingsSetAt\.(setup|garage))$/;

/**
 * Everything compared, one row each. Pure.
 * @param {Side} gh github.io's side (rodillo-data) @param {Side} app rodillo.app's side (an export)
 * @param {{ today: string }} o a day key
 * @returns {{ what: string, github: string, app: string, same: boolean, expected?: string }[]}
 */
export function compareSides(gh, app, { today }) {
  const rows = [];
  const row = (what, a, b, expected) => {
    const same = sameDoc(a, b);
    rows.push({ what, github: show(a), app: show(b), same, ...(same || !expected ? {} : { expected }) });
  };
  const now = dayDate(today), nowMs = now.getTime();
  const gIds = gh.rides.map((r) => r.id).sort(), aIds = app.rides.map((r) => r.id).sort();
  row('rides: count', gIds.length, aIds.length);
  row('rides: ids only on one side', gIds.filter((id) => !aIds.includes(id)), aIds.filter((id) => !gIds.includes(id)));
  const aById = new Map(app.rides.map((r) => [r.id, r]));
  const differ = gh.rides.filter((r) => aById.has(r.id) && !sameDoc(r, aById.get(r.id)))
    .map((r) => `${r.id}: ${[...new Set([...Object.keys(r), ...Object.keys(aById.get(r.id))])].filter((k) => !sameDoc(r[k], aById.get(r.id)[k])).join(', ')}`);
  row('rides: summaries that differ', differ, []);
  const load = (s) => loadSeries(s.rides, now, 90).at(-1) || { ctl: 0, atl: 0, tsb: 0 };
  const gl = load(gh), al = load(app);
  row(`Training ${today}: Fitness, Fatigue, Form (cards)`, loadNow(gl), loadNow(al));
  row(`Training ${today}: CTL, ATL, TSB (one decimal)`, [gl.ctl, gl.atl, gl.tsb], [al.ctl, al.atl, al.tsb]);
  row('Training: fitness line, 90 days', loadSeries(gh.rides, now, 90), loadSeries(app.rides, now, 90));
  row('Training: weekly load, 12 weeks', weekly(gh.rides, 12, now), weekly(app.rides, 12, now));
  row('Training: power curve, 90 days', powerCurve(gh.rides, 90, nowMs), powerCurve(app.rides, 90, nowMs));
  row('Training: power curve, all time', powerCurve(gh.rides), powerCurve(app.rides));
  row('Training: FTP estimates', ftpEstimate(gh.rides, nowMs), ftpEstimate(app.rides, nowMs));
  for (let i = 0; i < 7; i++) {
    const k = dkey(addDays(now, i));
    row(`${i ? `Today + ${i}` : 'Today'} (${k})`, dayView(gh.plan, k), dayView(app.plan, k));
  }
  const dec31 = [];
  for (let d = 1; d <= 31; d++) { const k = `2026-12-${String(d).padStart(2, '0')}`; if (!sameDoc(dayView(gh.plan, k), dayView(app.plan, k))) dec31.push(k); }
  row('Calendar December 2026: days that differ', dec31, []);
  const gs = effectiveSettings(gh.plan, true), as = effectiveSettings(app.plan, false);
  for (const k of [...new Set([...Object.keys(gs), ...Object.keys(as)])].sort()) {
    row(`Settings: ${k}`, gs[k], as[k], k === 'setup' ? 'first-run marked done on rodillo.app' : undefined);
  }
  row('Garage: bike in use', currentBike(gs)?.id ?? null, currentBike(as)?.id ?? null);
  const planKeys = flatDiff(gh.plan, app.plan);
  row('Plan doc: keys that differ (other than the import\'s own)', planKeys.filter((k) => !EXPECTED_PLAN.test(k)), []);
  const expected = planKeys.filter((k) => EXPECTED_PLAN.test(k));
  if (expected.length) rows.push({ what: 'Plan doc: keys the import writes', github: '', app: expected.join(', '), same: false, expected: 'garage written out, first-run done' });
  row('Coach workouts', gh.workouts, app.workouts);
  row('Mine', gh.mine, app.mine);
  row('Coach notes (PROGRAM.md)', gh.notes, app.notes);
  return rows;
}

/** Dotted keys (two levels) where two plans differ. */
function flatDiff(a, b) {
  const out = [];
  for (const k of [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].sort()) {
    const x = a?.[k], y = b?.[k];
    if (sameDoc(x, y)) continue;
    const objs = x && y && typeof x === 'object' && typeof y === 'object' && !Array.isArray(x) && !Array.isArray(y) && ['settings', 'settingsSetAt', 'days', 'notes', 'daily'].includes(k);
    if (!objs) { out.push(k); continue; }
    for (const j of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) if (!sameDoc(x[j], y[j])) out.push(`${k}.${j}`);
  }
  return out;
}

function show(v) {
  const s = typeof v === 'string' ? (v.length > 60 ? `${v.length} characters` : v) : stable(v);
  return s.length > 90 ? `${s.slice(0, 87)}...` : s;
}

/** A side from a folder (rodillo-data) or a zip (GitHub's rodillo-data, or an export). */
export async function loadSide(p) {
  if (fs.statSync(p).isDirectory()) {
    const files = new Map();
    const walk = (rel) => fs.readdirSync(path.join(p, rel), { withFileTypes: true }).forEach((e) => {
      const r = path.posix.join(rel, e.name);
      if (e.name === '.git') return;
      if (e.isDirectory()) walk(r); else files.set(r, new Uint8Array(fs.readFileSync(path.join(p, r))));
    });
    walk('');
    return sideFromFiles(files);
  }
  return sideFromFiles(stripTop(await openDataZip(new Blob([fs.readFileSync(p)]))));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const t = args.indexOf('--today');
  const today = t >= 0 ? args.splice(t, 2)[1] : dkey(new Date());
  const [ghPath, appPath] = args;
  if (!ghPath || !appPath) { console.log('node tools/parity.mjs <rodillo-data dir or zip> <rodillo.app export zip> [--today YYYY-MM-DD]'); process.exit(2); }
  const g = await loadSide(ghPath), a = await loadSide(appPath);
  if (g.kind !== 'rodillo-data' || a.kind !== 'export') console.log(`note: expected rodillo-data then an export, got ${g.kind} then ${a.kind}`);
  const rows = compareSides(g.side, a.side, { today });
  const bad = rows.filter((r) => !r.same && !r.expected);
  console.log(`Parity, github.io (${ghPath}) vs rodillo.app (${appPath}), today ${today}, TZ ${Intl.DateTimeFormat().resolvedOptions().timeZone}\n`);
  for (const r of rows) {
    const mark = r.same ? 'same' : r.expected ? 'expected' : 'DIFF';
    console.log(`${mark.padEnd(8)} ${r.what}${r.same ? `: ${r.github}` : `\n         github.io:   ${r.github}\n         rodillo.app: ${r.app}${r.expected ? `\n         why: ${r.expected}` : ''}`}`);
  }
  console.log(`\n${rows.length} compared: ${rows.filter((r) => r.same).length} the same, ${rows.filter((r) => r.expected).length} expected, ${bad.length} differences.`);
  process.exit(bad.length ? 1 : 0);
}
