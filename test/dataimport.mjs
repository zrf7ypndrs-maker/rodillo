// The admin's rodillo-data import (launch session 7, js/dataimport.js): the zip read the way GitHub's Download ZIP
// gives it, what's imported and what's skipped with why, the plan and Mine as stored, the diff that makes a second run
// send nothing, the run itself against test/fake-api.mjs (removals only after confirming, refused rides named, a 409 in
// between, a rider refused), and the parity script (tools/parity.mjs): fixture -> import -> Export my data -> the same
// numbers. The fixture is synthetic but shaped like the real repo (no real data in this public repo).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { zip } from '../js/zip.js';
import { buildRide } from '../js/stats.js';
import { ApiSync, PRINT_CHARS, PLAN_PATH } from '../js/api-sync.js';
import { collectExport } from '../js/account.js';
import { checkPlan } from '../js/plancheck.js';
import {
  openDataZip, stripTop, dataFromFiles, importPlan, importMine, planImport, importChanges, withPrints, fingerprint,
  runImport, reportLines, planLines, libraryMap, stable, sameDoc, isWebp, githubIoGarage, GITHUB_IO_DEFAULTS,
} from '../js/dataimport.js';
import { sideFromFiles, compareSides } from '../tools/parity.mjs';
import { fakeApi } from './fake-api.mjs';

let n = 0;
const ok = (name) => { n++; console.log('ok -', name); };
const enc = new TextEncoder();
const dec = new TextDecoder();
const NOW = '2026-11-30T20:10:00.000Z';
const LATER = '2026-11-30T21:00:00.000Z';

const libraryFiles = JSON.parse(fs.readFileSync(new URL('../workouts/index.json', import.meta.url), 'utf8')).workouts;
const LIBRARY = libraryFiles.map((f) => JSON.parse(fs.readFileSync(new URL(`../workouts/${f}`, import.meta.url), 'utf8')));

/** A WebP file (RIFF header) of `size` bytes. */
function webp(size = 2048, fill = 7) {
  const b = new Uint8Array(size).fill(fill);
  b.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0);
  new DataView(b.buffer).setUint32(4, size - 8, true);
  b.set([...'WEBPVP8L'].map((c) => c.charCodeAt(0)), 8);
  return b;
}

/** A recorded ride like the app's: 1 Hz power, HR and cadence from buildRide. */
function ride(day, { minutes = 20, watts = 160, name = `Ride ${day}`, extra = {} } = {}) {
  const start = Date.parse(`${day}T19:15:00-06:00`);
  const samples = Array.from({ length: minutes * 60 }, (_, i) => ({ t: start + i * 1000, power: watts + ((i * 7) % 40), hr: 120 + (i % 30), cadence: 85, speed: 8, distance: i * 8 }));
  const doc = buildRide(samples, { name, ftp: 217, startMs: start, segs: null });
  Object.assign(doc.summary, extra);
  return doc;
}

const COACH = { version: 1, workouts: [{ ...LIBRARY.find((w) => w.id === 'easy-45-spinups'), id: 'coach-easy-40', name: 'Coach easy 40' }] };

/** A repo shaped like rodillo-data on Nov 30: what's in it and where. `o` changes parts for a test. */
function repo(o = {}) {
  const rides = o.rides || [ride('2026-11-10', { extra: { source: 'garmin', tags: ['imported', 'indoor'] } }), ride('2026-11-24', { extra: { workoutId: 'easy-45-spinups', bike: 'Canyon Lux Trail CF 7' } }), ride('2026-11-27')];
  const plan = o.plan || {
    name: 'Block 1: VO2max + MTB', ftp: 217, maxMinutes: 60,
    days: { '2026-11-30': 'strength', '2026-12-01': 'easy-45-spinups', '2026-12-02': 'coach-easy-40', '2026-12-03': 'rest', '2026-12-05': 'easy-45-spinups' },
    optional: ['2026-12-05'], notes: { '2026-12-01': 'Spin-ups at 110 rpm.' }, legend: { strength: 'Gym day. No ride.' },
    daily: { '2026-11-27': { action: 'kept', reason: 'Fresh enough.', at: '2026-11-27T13:11:00Z' } },
    settings: { riderKg: 77, riderName: 'Agustin', garage: null, bike: 'canyon-lux-trail-cf-7', shiftStyle: 'right', drivetrain: 'mtb-1x12-sram-t-32', bikeKg: 13.1, wheelCirc: 2.32, realDev: 6.05 },
    settingsSetAt: { riderKg: '2026-11-10T20:27:42.527Z', riderName: '2026-11-30T19:27:04.512Z', garage: '2026-11-14T01:13:56.581Z', bike: '2026-11-20T16:28:02.102Z', shiftStyle: '2026-11-20T16:28:03.897Z', drivetrain: '2026-11-20T16:28:03.897Z', bikeKg: '2026-11-20T16:28:02.102Z', wheelCirc: '2026-11-20T16:28:02.102Z', realDev: '2026-11-28T02:15:34.014Z' },
    ftpSetAt: '2026-11-12T01:51:28.620Z', ftpSource: 'ramp test 2026-11-11',
  };
  const files = {
    'README.md': '# rodillo-data', 'CLAUDE.md': '# instructions', '.github/workflows/whoop.yml': 'on: schedule',
    'coach/plan.json': JSON.stringify(plan, null, 2), 'coach/workouts.json': JSON.stringify(COACH, null, 2),
    'coach/PROGRAM.md': '# Program\n\n## Change log\n2026-11-30 (chat): test line\n', 'coach/DAILY.md': '# Daily coach',
    'garage/canyon-lux-trail-cf-7.webp': webp(4096, 1), 'garage/canyon-aeroad-cf-slx-7-di2.webp': webp(4096, 2),
    'whoop/daily.json': '{}', 'whoop/token.enc': 'x', 'scripts/whoop.mjs': '//', 'rides/.gitkeep': '',
    'index.json': JSON.stringify({ version: 1, rides: rides.map((r) => r.summary) }, null, 2),
    ...Object.fromEntries(rides.map((r) => [`rides/${r.summary.id.slice(0, 4)}/${r.summary.id}.json`, JSON.stringify(r)])),
    ...(o.mine ? { 'workouts/mine.json': JSON.stringify(o.mine) } : {}),
    ...(o.files || {}),
  };
  for (const k of o.drop || []) delete files[k];
  return { rides, plan, files };
}

/** GitHub's Download ZIP: every file under rodillo-data-main/. */
const githubZip = (files) => new Blob([zip(Object.entries(files).map(([p, d]) => ({ name: `rodillo-data-main/${p}`, data: typeof d === 'string' ? enc.encode(d) : d })))]);

/** The account before the first import: the workers.dev test plan with a starter block, a test ride, a Mine test. */
const testAccount = (o = {}) => fakeApi({
  role: 'admin',
  docs: {
    plan: { name: 'My plan', ftp: 150, days: { '2026-11-30': 'ramp-test' }, setup: 'new', starter: { block: 'get-fitter' }, settings: { countdownSound: 'soft', setup: 'done' }, settingsSetAt: { countdownSound: '2026-11-29T21:00:00.000Z', setup: '2026-11-30T16:20:00.000Z' } },
    mine: { version: 1, workouts: [{ id: 'mine-test-abc', name: 'Test', steps: [] }], deleted: {} },
    notes: '# My plan\n\nStarter block: Get fitter',
  },
  rides: [{ summary: { id: '2026-11-29T2100', start: '2026-11-30T03:00:00Z', tss: 5, name: 'workers.dev test ride' } }],
  ...o,
});
const yes = (remove = true) => async () => ({ go: true, remove });

// ------------------------------------------------------------------ reading the zip
const base = repo();
const files = await openDataZip(githubZip(base.files));
{
  assert.ok(files.has('coach/plan.json') && !files.has('rodillo-data-main/coach/plan.json'), 'top folder taken off');
  assert.equal(stripTop(new Map([['coach/plan.json', new Uint8Array()], ['coach/x', new Uint8Array()]])).has('coach/plan.json'), true, "the repo's own folder stays");
  assert.ok(isWebp(webp()) && !isWebp(enc.encode('not a picture at all')));
  ok("GitHub's zip opens with its rodillo-data-main/ folder taken off");
}
{
  const d = dataFromFiles(files);
  assert.deepEqual(d.rides.map((r) => r.id), base.rides.map((r) => r.summary.id), "index.json's rides, in its order");
  assert.equal(d.rides[0].text, base.files[`rides/2026/${base.rides[0].summary.id}.json`], 'the file text exactly as in the repo');
  assert.deepEqual(d.plan, base.plan);
  assert.deepEqual(d.workouts, COACH);
  assert.equal(d.mine, null, 'no workouts/mine.json in the repo: no Mine');
  assert.match(d.notes, /^# Program/);
  assert.deepEqual(d.photos.map((p) => p.model).sort(), ['canyon-aeroad-cf-slx-7-di2', 'canyon-lux-trail-cf-7']);
  const why = Object.fromEntries(d.skipped.map((s) => [s.path, s.why]));
  assert.match(why['coach/DAILY.md'], /instructions/);
  assert.match(why['whoop/daily.json'], /WHOOP/);
  assert.match(why['scripts/whoop.mjs'], /tools/);
  assert.match(why['.github/workflows/whoop.yml'], /tools/);
  assert.match(why['README.md'], /about the repo/);
  assert.match(why['rides/.gitkeep'], /not in index\.json/);
  assert.deepEqual(d.indexDiffers, []);
  ok('what the repo brings: rides, plan, coach workouts and notes, photos; everything else skipped with why');
}
{
  const r = repo();
  const id = r.rides[1].summary.id;
  const index = { version: 1, rides: r.rides.map((x) => (x.summary.id === id ? { ...x.summary, name: 'Renamed in the index' } : x.summary)) };
  index.rides.push({ id: '2026-11-28T1900', start: '2026-11-29T01:00:00Z' });
  const d = dataFromFiles(stripTop(await openDataZip(githubZip({
    ...r.files, 'index.json': JSON.stringify(index), 'rides/2026/2026-11-01T1900.json': '{}',
    'garage/bmx-9000.webp': webp(), 'garage/canyon-aeroad-cf-slx-7-di2.webp': enc.encode('plain text'),
  }))));
  assert.deepEqual(d.indexDiffers, [{ id, keys: ['name'] }]);
  const why = Object.fromEntries(d.skipped.map((s) => [s.path, s.why]));
  assert.match(why['index.json: 2026-11-28T1900'], /ride file is missing/);
  assert.match(why['rides/2026/2026-11-01T1900.json'], /not in index\.json/);
  assert.match(why['garage/bmx-9000.webp'], /bike model/);
  assert.match(why['garage/canyon-aeroad-cf-slx-7-di2.webp'], /WebP/);
  assert.throws(() => dataFromFiles(new Map([['README.md', enc.encode('x')]])), /doesn't look like rodillo-data/);
  ok('a ride missing its file, a file not in the index, an index entry that disagrees, odd photos: named, not guessed');
}

// ------------------------------------------------------------------ the plan and Mine as stored
{
  const server = { name: 'My plan', ftp: 150, days: { '2026-11-30': 'ramp-test' }, setup: 'new', starter: { block: 'get-fitter' }, settings: { setup: 'done' }, settingsSetAt: { setup: '2026-11-30T16:20:00.000Z' } };
  const { plan, filled } = importPlan(base.plan, server, NOW);
  assert.equal(plan.setup, undefined, "never setup: 'new'");
  assert.equal(plan.starter, undefined, 'a starter block on the account is replaced, not merged');
  assert.deepEqual(plan.days, base.plan.days, 'days exactly as in the repo');
  for (const k of ['name', 'ftp', 'maxMinutes', 'optional', 'notes', 'legend', 'daily', 'ftpSetAt', 'ftpSource']) assert.deepEqual(plan[k], base.plan[k], k);
  assert.deepEqual(filled, ['garage', 'setup']);
  assert.equal(plan.settings.setup, 'done');
  assert.equal(plan.settingsSetAt.setup, '2026-11-30T16:20:00.000Z', "the account's time, its value being the same");
  assert.deepEqual(plan.settings.garage.map((b) => b.id), ['canyon-lux-trail-cf-7', 'canyon-aeroad-cf-slx-7-di2'], "github.io's null garage = the two Canyons, written out");
  assert.equal(plan.settingsSetAt.garage, NOW, 'a new value gets the import time');
  assert.equal(plan.settings.bike, 'canyon-lux-trail-cf-7', 'the bike in use stays');
  for (const [k, v] of Object.entries(base.plan.settings)) if (k !== 'garage') assert.deepEqual(plan.settings[k], v, k);
  for (const [k, v] of Object.entries(base.plan.settingsSetAt)) if (k !== 'garage') assert.equal(plan.settingsSetAt[k], v, k);
  assert.deepEqual(importPlan(base.plan, plan, LATER).plan, plan, 'run again on what it wrote: the same plan, same times');
  const bare = importPlan({ name: 'x', days: {} }, null, NOW);
  assert.deepEqual(bare.filled, ['ftp', 'riderKg', 'garage', 'setup']);
  assert.equal(bare.plan.ftp, GITHUB_IO_DEFAULTS.ftp);
  assert.equal(bare.plan.ftpSetAt, NOW);
  assert.equal(bare.plan.settings.riderKg, 77);
  const own = importPlan({ ...base.plan, settings: { ...base.plan.settings, garage: [githubIoGarage()[1]] } }, null, NOW);
  assert.deepEqual(own.plan.settings.garage.map((b) => b.id), ['canyon-aeroad-cf-slx-7-di2'], 'a garage the plan has is kept as is');
  assert.ok(!own.filled.includes('garage'));
  ok("the plan: the repo's exactly, setup done, no starter, github.io's old defaults written out only where missing");
}
{
  const server = { version: 1, workouts: [{ id: 'mine-a', name: 'A' }, { id: 'mine-test', name: 'Test' }], deleted: { 'mine-old': '2026-11-01T00:00:00.000Z' } };
  const src = { version: 1, workouts: [{ id: 'mine-a', name: 'A2' }], deleted: {} };
  const m = importMine(src, server, NOW);
  assert.deepEqual(m.removed, ['mine-test']);
  assert.deepEqual(m.doc.workouts, [{ id: 'mine-a', name: 'A2' }]);
  assert.deepEqual(m.doc.deleted, { 'mine-test': NOW, 'mine-old': '2026-11-01T00:00:00.000Z' }, 'a tombstone so a cached copy stays gone');
  assert.deepEqual(importMine(src, m.doc, LATER), { doc: m.doc, removed: [] }, 'run again: nothing changes');
  const kept = importMine(src, server, NOW, true);
  assert.deepEqual(kept.doc.workouts.map((w) => w.id), ['mine-a', 'mine-test'], 'kept when the admin says so');
  assert.deepEqual(importMine(null, null, NOW).doc, { version: 1, workouts: [], deleted: {} }, 'no Mine in the repo: an empty one');
  ok('Mine: the repo\'s, the rest removed with a tombstone (or kept), stable on a second run');
}
{
  const d = await withPrints(dataFromFiles(files));
  assert.equal(d.rides[0].print, await fingerprint(d.rides[0].text));
  assert.match(d.rides[0].print, /^[0-9a-f]{64}$/);
  const prints = Object.fromEntries(d.rides.map((r) => [r.id, r.print]));
  const server = { plan: importPlan(d.plan, null, NOW).plan, workouts: d.workouts, mine: { version: 1, workouts: [], deleted: {} }, notes: d.notes, prints, photos: Object.fromEntries(d.photos.map((p) => [p.model, Buffer.from(p.bytes).toString('base64')])) };
  const same = planImport(d, server, LATER);
  assert.equal(importChanges(same), false, 'an account that matches: nothing to do');
  assert.equal(same.same, 3);
  const changed = planImport(d, { ...server, prints: { ...prints, [d.rides[0].id]: null, '2026-01-01T0000': 'f'.repeat(64) } }, LATER);
  assert.deepEqual([changed.add.length, changed.update.map((r) => r.id), changed.remove], [0, [d.rides[0].id], ['2026-01-01T0000']], 'a ride the app saved since goes again; one not in the zip is listed');
  assert.ok(stable({ b: 1, a: [{ d: 1, c: 2 }] }) === stable({ a: [{ c: 2, d: 1 }], b: 1 }) && sameDoc({ a: undefined }, {}));
  ok('the diff: fingerprints decide which rides go; docs and photos compared whole');
}

// ------------------------------------------------------------------ the run, against the fake API
{
  const fake = testAccount();
  const api = new ApiSync({ fetchImpl: fake.fetchImpl });
  let asked = null;
  const r1 = await runImport(api, dataFromFiles(files), { library: LIBRARY, now: () => NOW, confirm: async (p) => { asked = planLines(p); return { go: true, remove: true }; } });
  assert.match(asked[0], /3 to add, 0 changed, 0 already there, 1 on the account but not in the zip/);
  assert.deepEqual([r1.added.length, r1.updated, r1.removed, r1.kept], [3, [], ['2026-11-29T2100'], []]);
  assert.deepEqual(r1.docs, { workouts: 'replaced', mine: 'replaced', notes: 'replaced', plan: 'replaced' });
  assert.deepEqual(r1.mineRemoved, ['mine-test-abc']);
  assert.deepEqual(r1.photos, { 'canyon-lux-trail-cf-7': 'added', 'canyon-aeroad-cf-slx-7-di2': 'added' });
  assert.deepEqual(r1.check, [], 'checkPlan on the stored plan, with coach and Mine workouts in the library: OK');
  assert.deepEqual(fake.index().rides.map((x) => x.id), base.rides.map((x) => x.summary.id));
  assert.deepEqual(fake.ride(base.rides[1].summary.id), base.rides[1], 'the ride file as in the repo');
  assert.equal(fake.doc('notes'), files.get('coach/PROGRAM.md') && new TextDecoder().decode(files.get('coach/PROGRAM.md')), 'PROGRAM.md as the coach notes, as is');
  assert.deepEqual(fake.doc('workouts'), COACH);
  const plan = fake.doc('plan');
  assert.equal(plan.starter, undefined);
  assert.equal(plan.setup, undefined);
  assert.equal(plan.settings.setup, 'done');
  assert.equal(plan.settings.countdownSound, undefined, "the account's own settings don't survive: a mirror");
  assert.deepEqual(fake.doc('mine'), { version: 1, workouts: [], deleted: { 'mine-test-abc': NOW } });
  assert.deepEqual([...fake.state.photos.get('canyon-lux-trail-cf-7')], [...webp(4096, 1)]);
  const lines = reportLines(r1);
  assert.match(lines[0], /^Rides: 3 added, 0 updated, 1 removed, 0 unchanged\.$/);
  assert.ok(lines.some((l) => /^Plan check: OK\.$/.test(l)));
  assert.ok(lines.some((l) => /Skipped: .*whoop\/ \(2 files\): WHOOP is paused/.test(l)), lines.join('\n'));
  assert.ok(!lines.join(' ').includes('—'), 'no em dashes');
  ok('first run: rides, docs and photos in, the test ride and Mine workout removed after the yes, plan check OK');

  fake.state.calls.length = 0;
  let confirmed = false;
  const r2 = await runImport(api, dataFromFiles(files), { library: LIBRARY, now: () => LATER, confirm: async () => { confirmed = true; return { go: true, remove: true }; } });
  assert.equal(r2.nothing, true);
  assert.equal(confirmed, false, 'nothing to ask');
  assert.deepEqual(fake.state.calls.filter((c) => c.startsWith('POST')), [], 'a second run writes nothing');
  assert.match(reportLines(r2)[0], /^Nothing to change/);
  ok('second run: "Nothing to change", not one write');

  // a ride changed in the repo, and a ride the app saved again since (its fingerprint is gone): just those two go
  const changed = ride('2026-11-27', { name: 'Renamed by the coach' });
  const r3files = { ...base.files, [`rides/2026/${changed.summary.id}.json`]: JSON.stringify(changed) };
  await new ApiSync({ fetchImpl: fake.fetchImpl }).pushRide(base.rides[0]);
  fake.state.calls.length = 0;
  const r3 = await runImport(api, dataFromFiles(stripTop(await openDataZip(githubZip(r3files)))), { library: LIBRARY, now: () => LATER, confirm: yes() });
  assert.deepEqual(r3.updated.sort(), [base.rides[0].summary.id, changed.summary.id].sort());
  assert.deepEqual([r3.added, r3.removed, r3.same], [[], [], 1]);
  assert.deepEqual(fake.state.calls.filter((c) => c.startsWith('POST')), ['POST /api/import/rides 2']);
  assert.equal(fake.ride(changed.summary.id).summary.name, 'Renamed by the coach');
  ok('re-run: only the changed ride and the one the app saved again go, in one save');
}
{
  // removals declined: the test ride and the Mine workout stay; the rest is imported
  const fake = testAccount();
  const r = await runImport(new ApiSync({ fetchImpl: fake.fetchImpl }), dataFromFiles(files), { library: LIBRARY, now: () => NOW, confirm: yes(false) });
  assert.deepEqual([r.removed, r.kept, r.mineRemoved], [[], ['2026-11-29T2100'], []]);
  assert.ok(fake.ride('2026-11-29T2100'));
  assert.deepEqual(fake.doc('mine').workouts.map((w) => w.id), ['mine-test-abc']);
  assert.ok(reportLines(r).some((l) => /^Kept \(not in the zip, you chose to keep them\): 2026-11-29T2100\.$/.test(l)));
  // cancelled at the first question: nothing at all
  const fake2 = testAccount();
  const c = await runImport(new ApiSync({ fetchImpl: fake2.fetchImpl }), dataFromFiles(files), { library: LIBRARY, now: () => NOW, confirm: async () => ({ go: false, remove: false }) });
  assert.equal(c.cancelled, true);
  assert.deepEqual(fake2.state.calls.filter((x) => x.startsWith('POST')), []);
  assert.deepEqual(reportLines(c), ['Nothing was changed.']);
  ok('declining removal keeps those; cancelling writes nothing');
}
{
  // a ride the server refuses: the others still go, the refused one is named
  const bad = ride('2026-11-26');
  bad.summary.id = '2026-11-26Tbad!';
  const r = repo({ rides: [...repo().rides, bad] });
  const fake = testAccount();
  const rep = await runImport(new ApiSync({ fetchImpl: fake.fetchImpl }), dataFromFiles(stripTop(await openDataZip(githubZip(r.files)))), { library: LIBRARY, now: () => NOW, confirm: yes() });
  assert.equal(rep.added.length, 3);
  assert.deepEqual(rep.refused.map((x) => x.id), ['2026-11-26Tbad!']);
  assert.match(reportLines(rep).join('\n'), /Refused by the server: 2026-11-26Tbad! \(summary\.id must look like/);
  ok('a ride the server refuses is named in the report; the rest are saved');
}
{
  // the coach (or a device) writes the plan between the import's read and write: the plan is worked out again on it
  const fake = testAccount();
  let once = true;
  fake.state.beforeWrite = (name) => {
    if (name !== 'plan' || !once) return;
    once = false;
    const p = fake.doc('plan');
    fake.write('plan', { ...p, settings: { ...p.settings, setup: 'done' }, settingsSetAt: { ...p.settingsSetAt, setup: '2026-11-30T20:05:00.000Z' } });
  };
  await runImport(new ApiSync({ fetchImpl: fake.fetchImpl }), dataFromFiles(files), { library: LIBRARY, now: () => NOW, confirm: yes() });
  const plan = fake.doc('plan');
  assert.deepEqual(plan.days, base.plan.days);
  assert.equal(plan.settingsSetAt.setup, '2026-11-30T20:05:00.000Z', 'worked out again on the newer plan (its time kept, the value being the same)');
  assert.ok(fake.state.calls.filter((c) => c === 'POST /api/plan').length === 2, 'the 409, then the write');
  ok('a plan write in between: 409, worked out again on the newer plan, nothing lost');
}
{
  // a plan the check doesn't like is still stored as the repo has it, and the report says why
  const r = repo({ plan: { ...repo().plan, days: { ...repo().plan.days, '2026-12-04': 'no-such-workout' } } });
  const fake = testAccount();
  const rep = await runImport(new ApiSync({ fetchImpl: fake.fetchImpl }), dataFromFiles(stripTop(await openDataZip(githubZip(r.files)))), { library: LIBRARY, now: () => NOW, confirm: yes() });
  assert.deepEqual(rep.check, ['plan 2026-12-04: unknown workout "no-such-workout"']);
  assert.match(reportLines(rep).join('\n'), /Plan check: 1 problem: plan 2026-12-04: unknown workout/);
  assert.deepEqual(checkPlan(fake.doc('plan'), libraryMap(LIBRARY, COACH.workouts, []), COACH.workouts), rep.check, 'the same check as tools/daily.mjs --check');
  ok('the plan check runs on the stored plan with the coach and Mine workouts in the library');
}
{
  // a rider is refused by the API before anything is read or written
  const fake = testAccount({ role: 'rider' });
  await assert.rejects(runImport(new ApiSync({ fetchImpl: fake.fetchImpl }), dataFromFiles(files), { library: LIBRARY, now: () => NOW, confirm: yes() }), (e) => e.status === 403);
  assert.deepEqual(fake.state.calls.filter((c) => c.startsWith('POST')), []);
  ok('a rider (not the admin) is refused: 403, nothing written');
}
{
  // the import's saves carry the fingerprints and stay within the server's limits
  const fake = testAccount({ limits: { rideBytes: 384 * 1024, batchBytes: 40 * 1024, batchRides: 2, deleteIds: 50, docBytes: 512 * 1024, notesBytes: 256 * 1024, photoBytes: 256 * 1024 } });
  const api = new ApiSync({ fetchImpl: fake.fetchImpl });
  const docs = [ride('2026-11-01', { minutes: 5 }), ride('2026-11-02', { minutes: 5 }), ride('2026-11-03', { minutes: 5 })];
  const texts = docs.map((d) => JSON.stringify(d)), prints = await Promise.all(texts.map(fingerprint));
  const sent = [];
  const spy = new ApiSync({ fetchImpl: async (url, init) => { if (init?.body) sent.push(String(init.body)); return fake.fetchImpl(url, init); } });
  await spy.importRides(texts, prints);
  assert.ok(sent.every((b) => b.length <= 40 * 1024 || JSON.parse(b).rides.length === 1), 'each save within batchBytes, prints counted');
  assert.deepEqual(sent.flatMap((b) => JSON.parse(b).prints), prints, 'each ride with its own fingerprint, in order');
  assert.deepEqual(await api.importPrints(), Object.fromEntries(docs.map((d, i) => [d.summary.id, prints[i]])).constructor === Object ? { ...Object.fromEntries(docs.map((d, i) => [d.summary.id, prints[i]])), '2026-11-29T2100': null } : null);
  assert.equal(PRINT_CHARS, 67);
  await api.deleteRides(docs.map((d) => d.summary.id));
  assert.deepEqual(await api.importPrints(), { '2026-11-29T2100': null });
  ok('ApiSync importRides / importPrints / deleteRides: fingerprints in order, packed within the limits');
}

// ------------------------------------------------------------------ parity: rodillo-data vs an export after the import
{
  const fake = testAccount();
  const api = new ApiSync({ fetchImpl: fake.fetchImpl });
  await runImport(api, dataFromFiles(files), { library: LIBRARY, now: () => NOW, confirm: yes() });
  const entries = await collectExport(api, { settings: {}, today: '2026-11-30' });
  const exp = stripTop(new Map(entries.map((e) => [e.name, typeof e.data === 'string' ? enc.encode(e.data) : e.data])));
  const app = sideFromFiles(exp), gh = sideFromFiles(files);
  assert.equal(app.kind, 'export');
  assert.equal(gh.kind, 'rodillo-data');
  const rows = compareSides(gh.side, app.side, { today: '2026-11-30' });
  const bad = rows.filter((r) => !r.same && !r.expected);
  assert.deepEqual(bad, [], 'no difference the import did not mean');
  assert.deepEqual(rows.filter((r) => r.expected).map((r) => r.what), ['Settings: setup', 'Plan doc: keys the import writes']);
  assert.ok(rows.find((r) => r.what === 'Settings: garage').same, "github.io's two built-in Canyons = the garage written out");
  assert.ok(rows.find((r) => /Fitness, Fatigue, Form/.test(r.what)).same);
  // and it does catch a difference: a ride missing on rodillo.app
  const fewer = { ...app.side, rides: app.side.rides.slice(1) };
  const caught = compareSides(gh.side, fewer, { today: '2026-11-30' }).filter((r) => !r.same && !r.expected).map((r) => r.what);
  assert.ok(caught.includes('rides: count') && caught.includes('rides: ids only on one side'), caught.join(', '));
  ok(`parity (tools/parity.mjs): after the import the export matches rodillo-data on all ${rows.length} rows, and a missing ride is caught`);
}

// ------------------------------------------------------------------ several sessions a day (launch session 9)
{
  const fake = testAccount();
  const api = new ApiSync({ fetchImpl: fake.fetchImpl });
  await runImport(api, dataFromFiles(files), { library: LIBRARY, now: () => NOW, confirm: yes() });
  const repoPlan = JSON.parse(dec.decode(files.get('coach/plan.json')));
  const stored = (await api.getJson(PLAN_PATH)).json;
  assert.deepEqual(stored.days, repoPlan.days, 'rodillo-data\'s one-entry days come in exactly as they are');
  assert.ok(Object.values(stored.days).every((d) => typeof d === 'string'), 'no day became a list');
  // a list written on rodillo.app round-trips through Export my data
  await api.updatePlan((p) => { p.days['2026-12-03'] = ['strength', 'z2-45']; });
  const entries = await collectExport(api, { settings: {}, today: '2026-11-30' });
  const planEntry = entries.find((e) => e.name.endsWith('/plan.json'));
  const exported = JSON.parse(typeof planEntry.data === 'string' ? planEntry.data : dec.decode(planEntry.data));
  assert.deepEqual(exported.days['2026-12-03'], ['strength', 'z2-45']);
  assert.deepEqual(exported.days, { ...repoPlan.days, '2026-12-03': ['strength', 'z2-45'] });
  // parity reads a day the same whether it is stored as one entry or a one-item list, and catches a real difference
  const exp = stripTop(new Map(entries.map((e) => [e.name, typeof e.data === 'string' ? enc.encode(e.data) : e.data])));
  const app = sideFromFiles(exp).side, gh = sideFromFiles(files).side;
  const day = Object.keys(repoPlan.days).sort().find((k) => k >= '2026-11-30');
  const oneItem = { ...app, plan: { ...app.plan, days: { ...app.plan.days, [day]: [app.plan.days[day]] } } };
  const row = (side) => compareSides(gh, side, { today: day }).find((r) => r.what.startsWith('Today ('));
  assert.ok(row(oneItem).same, 'a one-item list reads as the one entry');
  const two = { ...app, plan: { ...app.plan, days: { ...app.plan.days, [day]: [app.plan.days[day], 'strength'] } } };
  assert.equal(row(two).same, false);
  assert.match(row(two).app, /strength/);
}
ok('several sessions a day: the import keeps one-entry days, a list round-trips through the export, parity reads both');

console.log(`\n${n} dataimport tests passed`);
