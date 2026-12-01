// Starter blocks (js/starter.js) and the shared plan check (js/plancheck.js, the rules of tools/daily.mjs --check).
// Every block, cap, set of days and start is built on an empty plan and on plans with days already in them, then held to
// the coach defaults: only the picked days, never over the cap, never over a day the plan had, 48 h between hard
// sessions, the ramp test first when the FTP is unknown, an easier last week, and the same check as daily.mjs --check.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { totalDuration } from '../js/engine/workout.js';
import { checkPlan, isHard } from '../js/plancheck.js';
import {
  BLOCKS, CAPS, WEEKDAYS, RAMP, OPENER, BLOCK_WEEKS, buildBlock, applyBlock, blockNotes, startDay, hardPerWeek, ftpKnown,
  choicesDone, plusDays, weekdayOf, daysBetween,
} from '../js/starter.js';
import { DEFAULT_SETTINGS } from '../js/engine/session.js';
import { dayEntries, dayTaken } from '../js/planday.js';

let n = 0;
const ok = (name) => { n++; console.log('ok -', name); };

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const files = JSON.parse(fs.readFileSync(path.join(root, 'workouts', 'index.json'), 'utf8')).workouts;
/** @type {Map<string, any>} */
const library = new Map(files.map((f) => { const w = JSON.parse(fs.readFileSync(path.join(root, 'workouts', f), 'utf8')); return [w.id, w]; }));
const mins = (id) => totalDuration(library.get(id)) / 60;
const TODAY = '2026-11-30'; // a Monday

// ------------------------------------------------------------------ the plan check moved out of daily.mjs
assert.deepEqual(checkPlan({ days: { '2026-12-01': 'z2-60', '2026-12-02': 'rest', '2026-12-03': 'strength' } }, library), []);
assert.deepEqual(checkPlan({ days: { '2026-12-01': 'nope' } }, library), ['plan 2026-12-01: unknown workout "nope"']);
assert.deepEqual(checkPlan({ maxMinutes: 60, days: { '2026-12-01': 'z2-90' } }, library), ['plan 2026-12-01: z2-90 is 90 min, over the 60-min cap']);
assert.deepEqual(checkPlan({ days: {}, daily: { '2026-12-01': { action: 'nah' } } }, library), ['daily 2026-12-01: bad action "nah"', 'daily 2026-12-01: missing reason']);
assert.deepEqual(checkPlan({ days: {} }, library, [{ id: 'x', name: 'X', steps: [] }]), ['workout x: no steps']);
assert.ok(isHard(library.get('vo2-4x4-108')) && isHard(library.get(RAMP)) && !isHard(library.get('z2-60')) && !isHard(null));
ok('checkPlan / isHard: the daily.mjs --check rules, now shared');

// daily.mjs --check runs the same function: a plan it passes and one it fails, on a rodillo-data folder on disk
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rodillo-data-'));
  fs.mkdirSync(path.join(dir, 'coach'));
  const run = (plan) => { fs.writeFileSync(path.join(dir, 'coach', 'plan.json'), JSON.stringify(plan)); return spawnSync(process.execPath, [path.join(root, 'tools', 'daily.mjs'), dir, '--check'], { encoding: 'utf8' }); };
  const good = run({ ftp: 200, maxMinutes: 60, days: { '2026-12-01': 'z2-60' } });
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /Plan OK: 1 days/);
  const bad = run({ ftp: 200, maxMinutes: 45, days: { '2026-12-01': 'z2-60' } });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /over the 45-min cap/);
  // days with several sessions (launch session 9): the list rules, and the brief reads them
  const list = run({ ftp: 200, maxMinutes: 60, days: { '2026-12-01': ['strength', 'z2-45'], '2026-12-02': 'z2-60', '2026-12-03': ['z2-45', 'vo2-4x4-108'] } });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /Plan OK: 3 days/);
  const badList = run({ ftp: 200, days: { '2026-12-01': ['rest', 'z2-45'], '2026-12-02': ['strength', 'strength'] } });
  assert.equal(badList.status, 1);
  assert.match(badList.stderr, /"rest" can't share a day[^]*"strength" twice/);
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ rides: [{ id: '2026-12-02T0700', name: 'Zone 2', workoutId: 'z2-45', durSec: 2700, tss: 30 }] }));
  fs.writeFileSync(path.join(dir, 'coach', 'plan.json'), JSON.stringify({ name: 'B', ftp: 200, days: { '2026-12-02': ['z2-45', 'vo2-4x4-108'], '2026-12-03': ['strength', 'z2-45'] } }));
  const brief = spawnSync(process.execPath, [path.join(root, 'tools', 'daily.mjs'), dir, '2026-12-03'], { encoding: 'utf8' });
  assert.equal(brief.status, 0, brief.stderr);
  assert.match(brief.stdout, /2026-12-02 Wed {2}z2-45 {2}AS PLANNED: Zone 2 TSS 30 {2}\(day: z2-45 \+ vo2-4x4-108\)/);
  assert.match(brief.stdout, /2026-12-02 Wed {2}vo2-4x4-108 \(HARD\) {2}SUBSTITUTED/);
  assert.match(brief.stdout, /> 2026-12-03 Thu {2}strength\n {6}\+ Zone 2, 45 min/);
  fs.rmSync(dir, { recursive: true });
}
ok('tools/daily.mjs --check still answers Plan OK / PLAN CHECK FAILED through it');

// ------------------------------------------------------------------ small rules
assert.equal(startDay('today', TODAY), TODAY);
assert.equal(startDay('monday', TODAY), '2026-12-07', 'on a Monday, next Monday is a week on');
assert.equal(startDay('monday', '2026-12-03'), '2026-12-07');
assert.equal(startDay('monday', '2026-12-06'), '2026-12-07', 'Sunday: tomorrow');
assert.equal(weekdayOf('2026-11-30'), 0);
assert.equal(weekdayOf('2026-12-06'), 6);
assert.equal(daysBetween('2026-11-30', '2026-12-02'), 2);
assert.equal(plusDays('2026-12-31', 1), '2027-01-01');
assert.equal(hardPerWeek(3, 60), 2);
assert.equal(hardPerWeek(5, 60), 2, '5 h');
assert.equal(hardPerWeek(4, 90), 3, '6 h');
assert.equal(hardPerWeek(7, 45), 2, '5.25 h');
assert.equal(ftpKnown({ ftpSetAt: '2026-11-01' }, { ftp: DEFAULT_SETTINGS.ftp }), true, 'tested');
assert.equal(ftpKnown({}, { ftp: 230 }), true, 'typed in first-run');
assert.equal(ftpKnown({}, { ftp: DEFAULT_SETTINGS.ftp }), false, 'still the default: first-run\'s ramp test choice');
assert.equal(ftpKnown(null, {}), false);
assert.equal(choicesDone({ block: 'get-fitter', days: [0, 2, 4], cap: 60, start: 'today' }), true);
assert.equal(choicesDone({ block: 'get-fitter', days: [0], cap: 60, start: 'today' }), false, 'two days at least');
assert.equal(choicesDone({ block: 'get-fitter', days: [0, 0], cap: 60, start: 'today' }), false);
assert.equal(choicesDone({ block: 'nope', days: [0, 2], cap: 60, start: 'today' }), false);
assert.equal(choicesDone({ block: 'climbing', days: [0, 2], cap: 75, start: 'today' }), false);
assert.equal(choicesDone({ block: 'climbing', days: [0, 2], cap: 90, start: 'later' }), false);
assert.equal(choicesDone({ block: 'climbing', days: [0, 7], cap: 90, start: 'today' }), false);
ok('startDay, hardPerWeek, ftpKnown, choicesDone');

// every slot workout exists in the library (an id renamed in workouts/ would quietly turn a hard day into Zone 2)
for (const [id, b] of Object.entries(BLOCKS)) for (const cap of CAPS) for (const s of b.slots(cap)) for (const w of s) assert.ok(library.has(w), `${id} ${cap}: ${w}`);
for (const w of ['z2-45', 'z2-60', 'z2-90', 'sim-rolling-45', OPENER, RAMP]) assert.ok(library.has(w), w);
ok('every workout a block names is in the library');

// ------------------------------------------------------------------ the rules, on every combination
/** Every rule a built block keeps; returns the plan after applyBlock. */
function holds(c, plan, { known, today = TODAY, label }) {
  const before = JSON.parse(JSON.stringify(plan));
  const b = buildBlock(c, { plan, library, today, ftpKnown: known });
  assert.deepEqual(plan, before, `${label}: buildBlock doesn't change the plan`);
  const after = JSON.parse(JSON.stringify(plan));
  const written = applyBlock(after, b, library, '2026-11-30T12:00:00Z');
  const all = Object.entries(b.entries);
  // only free days that the rider picked, inside the block, from today on
  for (const [k, v] of all) {
    assert.ok(c.days.includes(weekdayOf(k)), `${label}: ${k} ${v} is on a day the rider didn't pick`);
    assert.ok(k >= b.start && k <= b.end && k >= today, `${label}: ${k} outside the block`);
    assert.ok(!dayTaken(before.days?.[k]), `${label}: ${k} was already planned`);
    if (v !== 'rest') {
      assert.ok(library.has(v), `${label}: ${v} is a library workout`);
      assert.ok(mins(v) <= c.cap + 0.5, `${label}: ${k} ${v} is ${mins(v)} min, over ${c.cap}`);
    }
  }
  // days already in the plan stay exactly as they were
  for (const [k, v] of Object.entries(before.days || {})) assert.deepEqual(after.days[k], v, `${label}: ${k} kept`);
  assert.deepEqual(written.sort(), Object.keys(b.entries).sort());
  // 48 h between hard sessions, counting the plan's own days
  const hardKeys = Object.entries(after.days).filter(([, v]) => dayEntries(v).some((e) => isHard(library.get(e)))).map(([k]) => k).filter((k) => k >= plusDays(b.start, -2)).sort();
  for (let i = 1; i < hardKeys.length; i++) assert.ok(daysBetween(hardKeys[i - 1], hardKeys[i]) >= 2, `${label}: hard ${hardKeys[i - 1]} and ${hardKeys[i]} are under 48 h apart`);
  // at most hardPerWeek hard sessions in each build week; week 4 has no hard session but the retest
  for (let w = 0; w < BLOCK_WEEKS; w++) {
    const from = plusDays(b.start, w * 7), to = plusDays(from, 6);
    const hard = all.filter(([k, v]) => k >= from && k <= to && isHard(library.get(v)));
    if (w < BLOCK_WEEKS - 1) assert.ok(hard.length <= b.hardPerWeek, `${label}: week ${w + 1} has ${hard.length} hard`);
    else assert.ok(hard.every(([, v]) => v === RAMP), `${label}: week 4 is easy`);
  }
  // the same check as tools/daily.mjs --check
  assert.deepEqual(checkPlan(after, library), [], `${label}: plan check`);
  return { b, after };
}

const DAY_SETS = [[0, 2, 4], [1, 3, 5, 6], [0, 1, 2, 3, 4, 5, 6], [5, 6], [0, 1], [2, 4, 6], [0, 1, 2, 3, 4]];
let combos = 0;
for (const block of Object.keys(BLOCKS)) {
  for (const cap of CAPS) {
    for (const days of DAY_SETS) {
      for (const start of /** @type {const} */ (['today', 'monday'])) {
        for (const known of [true, false]) {
          for (const today of [TODAY, '2026-12-03', '2026-12-06']) {
            const c = { block, days, cap, start };
            const label = `${block} ${cap} ${days.map((d) => WEEKDAYS[d]).join('')} ${start} ${known ? 'known' : 'unknown'} ${today}`;
            const { b } = holds(c, { name: 'My plan', days: {} }, { known, today, label });
            const rides = Object.entries(b.entries).filter(([, v]) => v !== 'rest').sort();
            // the ramp test opens the block when the FTP is unknown (on a picked day, the first one that's free)
            if (!known) assert.equal(rides[0][1], RAMP, `${label}: ramp test first`);
            else assert.ok(!rides.slice(0, 3).some(([, v]) => v === RAMP), `${label}: no ramp test first`);
            // a retest closes the FTP blocks (when the last week has a ride), never Get fitter
            const last = rides.at(-1);
            if (BLOCKS[block].retest) assert.equal(last[1], RAMP, `${label}: retest last`);
            else assert.notEqual(last[1], RAMP, `${label}: no retest`);
            combos++;
          }
        }
      }
    }
  }
}
ok(`${combos} combinations: picked days only, cap, 48 h, hard per week, ramp first, retest, plan check`);

// ------------------------------------------------------------------ the live check's case, in detail
{
  // first-run picked the ramp test (FTP stays the default) on Nov 30; the rider picks Get fitter on Mon, Wed, Fri at 60 min
  const plan = { name: 'My plan', ftp: DEFAULT_SETTINGS.ftp, days: { '2026-11-30': RAMP }, setup: 'new' };
  const c = { block: 'get-fitter', days: [0, 2, 4], cap: 60, start: 'today' };
  const { b, after } = holds(c, plan, { known: ftpKnown(plan, DEFAULT_SETTINGS), label: 'live check' });
  assert.equal(after.days['2026-11-30'], RAMP, 'first-run\'s ramp test stays');
  assert.equal(b.kept['2026-11-30'], RAMP);
  assert.equal(b.ramp, true);
  assert.equal(Object.values(b.entries).filter((v) => v === RAMP).length, 0, 'no second ramp test');
  assert.equal(b.start, '2026-11-30');
  assert.equal(b.end, '2026-12-27');
  assert.ok(!after.days['2026-12-01'], 'Tuesday free: not picked');
  // 3 days a week for 3 weeks, week 4: 2 rides (60% of 3) and a rest
  const weeks = [0, 1, 2, 3].map((w) => Object.entries(after.days).sort().filter(([k]) => k >= plusDays('2026-11-30', w * 7) && k <= plusDays('2026-11-30', w * 7 + 6)));
  assert.deepEqual(weeks.map((w) => w.length), [3, 3, 3, 3]);
  assert.deepEqual(weeks[3].map(([, v]) => v), ['z2-45', 'rest', OPENER], 'week 4: Zone 2, rest, the short opener last');
  assert.equal(after.maxMinutes, 60);
  assert.equal(after.name, 'Get fitter, 4 weeks');
  assert.deepEqual(after.starter, { block: 'get-fitter', start: '2026-11-30', end: '2026-12-27', days: ['Mon', 'Wed', 'Fri'], maxMinutes: 60, at: '2026-11-30T12:00:00Z' });
  assert.equal(after.setup, 'new', 'other keys stay as they are');
  // week 2 steps up on week 1: Zone 2 goes from 45 to 60 min
  assert.ok(weeks[0].some(([, v]) => v === 'z2-45') && weeks[1].some(([, v]) => v === 'z2-60'));
}
ok('live check case: Get fitter on Mon, Wed, Fri at 60 min keeps first-run\'s ramp test');

// ------------------------------------------------------------------ days already in the plan
{
  const plan = {
    name: 'Block 1', ftp: 230, ftpSetAt: '2026-10-01', settings: { ftp: 230 }, daily: { '2026-11-29': { action: 'kept', reason: 'fine' } },
    days: { '2026-12-01': 'vo2-6x4-110', '2026-12-02': 'strength', '2026-12-09': 'z2-120', '2026-12-25': 'rest' },
  };
  const c = { block: 'ftp-builder', days: [1, 2, 3, 4], cap: 60, start: 'today' };
  const { b, after } = holds(c, plan, { known: true, label: 'existing days' });
  assert.deepEqual(Object.keys(b.kept).sort(), ['2026-12-01', '2026-12-02', '2026-12-09', '2026-12-25']);
  assert.equal(after.maxMinutes, undefined, 'a kept 2-hour ride: no plan-wide cap that would fail the check');
  assert.deepEqual(after.daily, plan.daily);
  assert.equal(after.ftp, 230);
  // a hard day the day before a Monday start counts too
  const sat = { name: 'x', days: { '2026-12-06': 'vo2-4x4-108' } };
  const s = holds({ block: 'ftp-builder', days: [0, 2, 4], cap: 60, start: 'monday' }, sat, { known: true, label: 'hard day before' });
  assert.ok(!isHard(library.get(s.after.days['2026-12-07'])), 'Monday after a Sunday VO2 is easy');
  // a past plan with a long day keeps maxMinutes off; an older shorter cap is replaced by the new one
  const old = holds({ block: 'get-fitter', days: [0, 2, 4], cap: 90, start: 'today' }, { maxMinutes: 45, days: { '2026-11-01': 'z2-45' } }, { known: true, label: 'old cap' });
  assert.equal(old.after.maxMinutes, 90);
}
ok('days already in the plan are kept, count for the 48 hours, and keep maxMinutes honest');

// ------------------------------------------------------------------ days with several sessions (launch session 9)
{
  const plan = { name: 'x', ftp: 230, ftpSetAt: '2026-10-01', days: { '2026-12-01': ['strength', 'z2-45'], '2026-12-03': ['z2-45', 'vo2-4x4-108'] } };
  const c = { block: 'ftp-builder', days: [0, 1, 2, 3, 4], cap: 60, start: 'today' };
  const { b, after } = holds(c, plan, { known: true, label: 'list days' });
  assert.deepEqual(after.days['2026-12-01'], ['strength', 'z2-45'], 'a day with entries is never touched');
  assert.deepEqual(after.days['2026-12-03'], ['z2-45', 'vo2-4x4-108']);
  assert.ok(!b.entries['2026-12-01'] && !b.entries['2026-12-03']);
  assert.ok(!isHard(library.get(after.days['2026-12-02'])) && !isHard(library.get(after.days['2026-12-04'])), 'the VO2 inside a list counts for the 48 hours');
  const notes = blockNotes('', b, c, TODAY, library);
  assert.match(notes, /2026-12-01 strength \(strength\) \+ Zone 2, 45 min \(z2-45\)/, 'kept list days in the notes');
  // a ramp test inside a list is the block's opening test
  const ramp = buildBlock({ block: 'get-fitter', days: [0, 2, 4], cap: 60, start: 'today' }, { plan: { days: { '2026-12-01': ['strength', RAMP] } }, library, today: TODAY, ftpKnown: false });
  assert.ok(!Object.entries(ramp.entries).some(([k, v]) => v === RAMP && k < plusDays(ramp.start, 21)), 'no second ramp test in the build weeks');
}
ok('starter blocks with list days: kept as they are, their hard sessions count, a planned ramp test inside one counts');

// ------------------------------------------------------------------ caps
{
  const at45 = buildBlock({ block: 'ftp-builder', days: [0, 2, 4], cap: 45, start: 'today' }, { plan: {}, library, today: TODAY, ftpKnown: true });
  assert.ok(Object.values(at45.entries).every((v) => v === 'rest' || mins(v) <= 45));
  const at90 = holds({ block: 'ftp-builder', days: [0, 1, 2, 3, 4, 5], cap: 90, start: 'today' }, {}, { known: true, label: '90' });
  assert.equal(at90.b.hardPerWeek, 3);
  assert.ok(Object.values(at90.b.entries).includes('sweetspot-3x12'), 'sweet spot fits 90');
  assert.ok(Object.values(at90.b.entries).includes('z2-90'), 'a long ride at 90');
  const climb = holds({ block: 'climbing', days: [0, 2, 4, 6], cap: 60, start: 'today' }, {}, { known: true, label: 'climb' });
  assert.ok(Object.values(climb.b.entries).includes('mtb-climbs-4x6') && Object.values(climb.b.entries).includes('sim-rolling-45'));
  // the library changes: a slot workout that's gone (or too long) becomes a Zone 2 day, never an unknown id
  const small = new Map([...library].filter(([id]) => !id.startsWith('vo2-')));
  const b = buildBlock({ block: 'ftp-builder', days: [0, 2, 4], cap: 60, start: 'today' }, { plan: {}, library: small, today: TODAY, ftpKnown: true });
  assert.deepEqual(checkPlan({ days: b.entries }, small), []);
}
ok('caps: 45 keeps to what fits, 90 opens sweet spot and long rides, missing workouts fall back to Zone 2');

// ------------------------------------------------------------------ coach notes, PROGRAM.md's shape
{
  const c = { block: 'get-fitter', days: [0, 2, 4], cap: 60, start: 'today' };
  const plan = { days: { '2026-11-30': RAMP } };
  const b = buildBlock(c, { plan, library, today: TODAY, ftpKnown: false });
  const fresh = blockNotes('', b, c, TODAY, library);
  for (const h of ['# Training program', '## Their rules', '## Coach defaults', '## The block', '## Change log']) assert.ok(fresh.includes(h), h);
  assert.match(fresh, /Rides on: Mon, Wed, Fri/);
  assert.match(fresh, /Longest weekday ride: 60 min/);
  assert.match(fresh, /Ramp test first/);
  assert.match(fresh, /2 hard sessions a week, at least 48 h apart/);
  assert.match(fresh, /No retest/);
  assert.match(fresh, /Kept as they were: 2026-11-30 Ramp FTP test \(ramp-test\)/);
  assert.match(fresh, /- 2026-11-30: Get fitter starter block, 2026-11-30 to 2026-12-27 picked in the app/);
  assert.equal((fresh.match(/^- Week \d \(/gm) || []).length, 4);
  assert.ok(!fresh.includes('\u2014'), 'no em dashes');
  // a coach's notes stay; the block goes above the change log, its line at the end of it
  const coach = '# Program\n\n## Their rules\n- Mornings only\n\n## Change log\n- 2026-11-01: Block 1 written.\n';
  const both = blockNotes(coach, b, c, TODAY, library);
  assert.ok(both.startsWith('# Program\n\n## Their rules\n- Mornings only'));
  assert.ok(both.indexOf('# Get fitter starter block') < both.indexOf('## Change log'));
  assert.match(both, /- 2026-11-01: Block 1 written.\n- 2026-11-30: Get fitter/);
  assert.equal((both.match(/^## Change log/gm) || []).length, 1);
  const noLog = blockNotes('Some notes', b, c, TODAY, library);
  assert.ok(noLog.startsWith('Some notes\n\n# Get fitter starter block'));
  assert.match(noLog, /## Change log\n- 2026-11-30/);
}
ok('blockNotes: their rules, coach defaults, the block and a dated change line; a coach\'s notes kept');

console.log(`\n${n} starter block tests passed`);
