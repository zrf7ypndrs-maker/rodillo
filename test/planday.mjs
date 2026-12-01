// A plan day with several sessions (launch session 9): js/planday.js (reading and writing a day, what a change loses,
// which ride counts for which entry, plan done) and checkPlan's list rules (js/plancheck.js). Old one-entry plans
// must read exactly as before.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  dayEntries, dayValue, setDay, dayRides, dayHas, dayTaken, allEntries, lostEntries, matchDay, doneCounts, isRide, NOT_RIDES, MAX_ENTRIES,
} from '../js/planday.js';
import { checkPlan, dayShapeProblems } from '../js/plancheck.js';

let n = 0;
const ok = (name) => { n++; console.log('ok -', name); };
const root = path.resolve(new URL('..', import.meta.url).pathname);
const library = new Map(JSON.parse(fs.readFileSync(path.join(root, 'workouts/index.json'), 'utf8')).workouts
  .map((f) => JSON.parse(fs.readFileSync(path.join(root, 'workouts', f), 'utf8'))).map((w) => [w.id, w]));

// ---- reading and writing a day
assert.deepEqual(dayEntries('z2-60'), ['z2-60'], 'one entry, as every plan has stored it');
assert.deepEqual(dayEntries(['z2-45', 'strength']), ['z2-45', 'strength']);
assert.deepEqual([dayEntries(undefined), dayEntries(null), dayEntries(''), dayEntries([])], [[], [], [], []]);
assert.deepEqual(dayEntries(['z2-45', '', 7, null, 'strength']), ['z2-45', 'strength'], 'junk inside a list is left out (checkPlan reports it)');
assert.deepEqual(dayEntries(5), []);
assert.equal(dayValue(['z2-60']), 'z2-60', 'one entry is stored as before, never as a one-item list');
assert.deepEqual(dayValue(['z2-45', 'strength']), ['z2-45', 'strength']);
assert.equal(dayValue([]), undefined);
const days = { a: 'z2-60', b: ['z2-45', 'strength'] };
setDay(days, 'a', ['z2-60', 'strength']); setDay(days, 'b', ['strength']); setDay(days, 'c', []);
assert.deepEqual(days, { a: ['z2-60', 'strength'], b: 'strength' }, 'two entries become a list, one goes back to a string, none leaves the day out');
setDay(days, 'a', []);
assert.deepEqual(days, { b: 'strength' });
assert.deepEqual(dayRides(['strength', 'z2-45', 'vo2-4x4-108']), ['z2-45', 'vo2-4x4-108']);
assert.deepEqual([dayHas('z2-60', 'z2-60'), dayHas(['z2-45', 'strength'], 'strength'), dayHas('rest', 'z2-60')], [true, true, false]);
assert.deepEqual([dayTaken('rest'), dayTaken([]), dayTaken(undefined)], [true, false, false], 'an empty list is an empty day (a starter block may fill it)');
assert.deepEqual(allEntries({ a: 'z2-60', b: ['z2-45', 'strength'] }), ['z2-60', 'z2-45', 'strength']);
assert.deepEqual([isRide('z2-45'), isRide('rest'), isRide('strength'), NOT_RIDES, MAX_ENTRIES], [true, false, false, ['rest', 'strength'], 3]);
ok('dayEntries / dayValue / setDay: one entry stays a string, two or more a list');

// ---- what a change loses
assert.deepEqual(lostEntries(['strength'], ['strength', 'z2-45']), [], 'adding loses nothing');
assert.deepEqual(lostEntries(['strength', 'z2-45'], ['z2-45', 'strength']), [], 'a reorder loses nothing');
assert.deepEqual(lostEntries(['strength'], ['vo2-4x4-108']), ['strength'], 'replacing loses the old one');
assert.deepEqual(lostEntries(['z2-45', 'z2-45'], ['z2-45']), ['z2-45'], 'two of the same down to one loses one');
assert.deepEqual(lostEntries([], ['z2-45']), []);
ok('lostEntries: additions and reorders lose nothing; replacing and removing do');

// ---- which ride counts for which entry
const R = (id, workoutId, x = {}) => ({ id, name: workoutId || 'Free ride', workoutId: workoutId ?? null, durSec: 2700, tss: 40, ...x });
const known = (id) => library.has(id);
{
  // two rides in one day (a double day), both as planned, ridden in either order
  const m = matchDay(['z2-45', 'vo2-4x4-108'], [R('2026-12-03T1800', 'z2-45'), R('2026-12-03T0700', 'vo2-4x4-108')], known);
  assert.deepEqual(m.matches.map((x) => [x.id, x.ride?.id, x.exact]), [['z2-45', '2026-12-03T1800', true], ['vo2-4x4-108', '2026-12-03T0700', true]]);
  assert.equal(m.done, true);
  assert.deepEqual(m.extra, []);
}
{
  // a ride plus strength: done once the ride is ridden, strength never waits on anything
  const m = matchDay(['strength', 'z2-45'], [R('2026-12-03T1800', 'z2-45')], known);
  assert.deepEqual(m.matches.map((x) => [x.id, x.index, x.exact]), [['z2-45', 1, true]]);
  assert.deepEqual([m.done, m.strength, m.rest], [true, true, false]);
  assert.equal(matchDay(['strength', 'z2-45'], [], known).done, false);
  assert.equal(matchDay('strength', [], known).done, false, 'a strength-only day has no ride to be done');
  assert.deepEqual(matchDay('strength', [], known).matches, []);
}
{
  // a ride matching the second entry: it counts there, the first stays open
  const m = matchDay(['vo2-4x4-108', 'z2-45'], [R('2026-12-03T0700', 'z2-45')], known);
  assert.deepEqual(m.matches.map((x) => [x.id, x.ride?.id ?? null]), [['vo2-4x4-108', null], ['z2-45', '2026-12-03T0700']]);
  assert.equal(m.done, false);
}
{
  // another workout in a ride's place takes the next unridden ride; a free ride never counts for an entry
  const m = matchDay(['vo2-4x4-108', 'z2-45'], [R('2026-12-03T1900', null), R('2026-12-03T1800', 'z2-60'), R('2026-12-03T0700', 'z2-45')], known);
  assert.deepEqual(m.matches.map((x) => [x.id, x.ride?.id, x.exact]), [['vo2-4x4-108', '2026-12-03T1800', false], ['z2-45', '2026-12-03T0700', true]]);
  assert.deepEqual(m.extra.map((r) => r.id), ['2026-12-03T1900']);
  assert.equal(m.done, true);
}
{
  // the same workout twice: each ride counts once
  const m = matchDay(['z2-45', 'z2-45'], [R('2026-12-03T0700', 'z2-45')], known);
  assert.deepEqual(m.matches.map((x) => !!x.ride), [true, false]);
  assert.equal(matchDay(['z2-45', 'z2-45'], [R('2026-12-03T1700', 'z2-45'), R('2026-12-03T0700', 'z2-45')], known).done, true);
}
{
  // an old one-entry plan reads exactly as before: the newest ride of the workout counts, else any structured ride
  const rides = [R('2026-12-03T2000', 'z2-60'), R('2026-12-03T1900', 'vo2-4x4-108'), R('2026-12-03T0700', 'vo2-4x4-108')];
  const m = matchDay('vo2-4x4-108', rides, known);
  assert.deepEqual(m.matches.map((x) => [x.ride.id, x.exact]), [['2026-12-03T1900', true]], 'newest of that workout first, like Today\'s ridden.find');
  const swap = matchDay('vo2-4x4-108', [R('2026-12-03T1900', null), R('2026-12-03T0700', 'z2-60')], known);
  assert.deepEqual([swap.matches[0].ride.id, swap.matches[0].exact, swap.done], ['2026-12-03T0700', false, true], 'the Zone 2 swap still ends the day');
  assert.equal(matchDay('vo2-4x4-108', [R('2026-12-03T1900', null)], known).done, false, 'a free ride alone leaves it open');
  assert.deepEqual(matchDay('gone-workout', [R('x', 'gone-workout')], known).matches, [], 'unknown ids are left out, as before');
}
ok('matchDay: same workout first, then the next unridden ride; free rides never count; one-entry days as before');

// ---- plan done
assert.deepEqual(doneCounts(matchDay(['z2-45', 'vo2-4x4-108'], [R('a', 'z2-45'), R('b', 'z2-60')], known).matches, false), { done: 1, planned: 2 }, 'a swap is ridden but not done as planned');
assert.deepEqual(doneCounts(matchDay(['z2-45', 'vo2-4x4-108'], [R('a', 'z2-45')], known).matches, true), { done: 1, planned: 1 }, 'today: the open ride doesn\'t count yet');
assert.deepEqual(doneCounts(matchDay(['strength', 'z2-45'], [], known).matches, false), { done: 0, planned: 1 }, 'strength is never missed');
assert.deepEqual(doneCounts(matchDay('z2-60', [R('a', 'z2-60')], known).matches, false), { done: 1, planned: 1 });
ok('doneCounts: every planned ride once, done only as planned, strength never missed');

// ---- checkPlan with lists
const plan = (d, x = {}) => ({ days: d, ...x });
assert.deepEqual(checkPlan(plan({ a: 'z2-60', b: 'rest', c: 'strength' }), library), [], 'old one-entry plan: OK as before');
assert.deepEqual(checkPlan(plan({ a: ['z2-45', 'strength'], b: ['vo2-4x4-108', 'z2-45', 'strength'], c: ['z2-45', 'z2-45'] }), library), []);
assert.deepEqual(checkPlan(plan({ a: ['z2-60'] }), library), [], 'a one-item list reads fine (writers never make one)');
assert.deepEqual(checkPlan(plan({ a: ['z2-45', 'z2-45', 'z2-45', 'strength'] }), library), ['plan a: 4 sessions, at most 3 a day']);
assert.deepEqual(checkPlan(plan({ a: ['rest', 'z2-45'] }), library), ['plan a: "rest" can\'t share a day with other sessions']);
assert.deepEqual(checkPlan(plan({ a: ['strength', 'z2-45', 'strength'] }), library), ['plan a: "strength" twice, at most once a day']);
assert.deepEqual(checkPlan(plan({ a: [] }), library), ['plan a: an empty list; leave the day out instead']);
assert.deepEqual(checkPlan(plan({ a: ['z2-45', 5] }), library), ['plan a: each entry is a workout id, "rest" or "strength"']);
assert.deepEqual(checkPlan(plan({ a: ['z2-45', 'nope'] }), library), ['plan a: unknown workout "nope"']);
assert.deepEqual(checkPlan(plan({ a: 'nope', b: '' }), library), ['plan a: unknown workout "nope"', 'plan b: unknown workout ""'], 'one-entry messages as before');
assert.deepEqual(checkPlan(plan({ a: ['z2-45', 'z2-60'] }, { maxMinutes: 50 }), library), ['plan a: z2-60 is 60 min, over the 50-min cap'], 'the cap is per ride');
assert.deepEqual(checkPlan(plan({ a: ['z2-45', 'z2-45'] }, { maxMinutes: 50 }), library), [], 'two 45-min rides under a 50-min cap: fine, the cap isn\'t the day\'s total');
assert.deepEqual(dayShapeProblems('a', 'z2-60'), []);
ok('checkPlan: at most 3 a day, rest alone, strength once, cap per ride; old messages unchanged');

console.log(`\n${n} planday checks passed`);
