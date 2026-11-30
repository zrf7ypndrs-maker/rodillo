// First-run setup (js/setup.js), the pure part: who gets it, the steps and their checks, the bike and gearing choices,
// and the settings it writes. The screens themselves are checked by the smoke test (desktop and phone).
import assert from 'node:assert/strict';
import {
  needsSetup, clampTo, inRange, bikeChoices, bikeFromPreset, wheelForType, gearingChoices, startAnswers, stepDone, setupSettings,
  SETUP_STEPS, FTP_RANGE, KG_RANGE, stepLabel, STARTER_STEPS, startPick, starterStepDone, toggleDay, starterChoices,
} from '../js/setup.js';
import { BLOCKS, CAPS } from '../js/starter.js';
import { BIKE_PRESETS } from '../js/engine/bikes.js';
import { DRIVETRAINS } from '../js/engine/drivetrain.js';
import { DEFAULT_SETTINGS } from '../js/engine/session.js';
import { garageOf, currentBike } from '../js/engine/garage.js';

let n = 0;
const ok = (name) => { n++; console.log('ok -', name); };

// who gets it: a plan made new (starterPlan), until settings say done on any device; never an existing rider
assert.equal(needsSetup(null, {}), false);
assert.equal(needsSetup({ name: 'My plan', days: {}, setup: 'new' }, { setup: '' }), true);
assert.equal(needsSetup({ name: 'My plan', days: {}, setup: 'new' }, { setup: 'done' }), false, 'done on this device');
assert.equal(needsSetup({ name: 'My plan', days: {}, setup: 'new', settings: { setup: 'done' } }, {}), false, 'done on another device');
assert.equal(needsSetup({ name: 'My plan', days: {}, setup: 'done' }, {}), false);
// plans from before launch session 5: only the untouched starter plan
assert.equal(needsSetup({ name: 'My plan', ftp: 200, days: {} }, {}), true, 'an untouched starter from session 4');
assert.equal(needsSetup({ name: 'My plan', ftp: 200, days: {}, settings: { titleMusic: 'soft' } }, {}), false, 'a rider who changed a setting');
assert.equal(needsSetup({ name: 'My plan', days: { '2026-11-30': 'z2-60' } }, {}), false);
assert.equal(needsSetup({ name: 'My plan', days: {}, ftpSetAt: '2026-11-20T00:00:00Z' }, {}), false);
assert.equal(needsSetup({ name: 'My plan', days: {}, daily: { '2026-11-20': { action: 'kept' } } }, {}), false);
assert.equal(needsSetup({ name: 'Block 1', days: {} }, {}), false, "Agustín's plan (or any real plan)");
assert.equal(needsSetup({ name: 'Block 1', days: { '2026-11-30': 'z2-60' }, settings: { ftp: 230 } }, DEFAULT_SETTINGS), false);
ok('needsSetup: new plans until done anywhere; an existing rider never');

// numbers: the buttons move on steps inside the range; typed numbers only need the range
assert.equal(clampTo(152, FTP_RANGE), 150);
assert.equal(clampTo(9999, FTP_RANGE), FTP_RANGE.max);
assert.equal(clampTo(-5, FTP_RANGE), FTP_RANGE.min);
assert.equal(clampTo(75.3, KG_RANGE), 75.5);
assert.equal(clampTo(Number.NaN, KG_RANGE), null);
assert.equal(clampTo('x', KG_RANGE), null);
assert.ok(inRange(223, FTP_RANGE) && !inRange(20, FTP_RANGE) && !inRange(Number.NaN, FTP_RANGE) && !inRange('200', FTP_RANGE));
ok('numbers: steps for the buttons, any typed value in range');

// steps and their checks
assert.deepEqual(SETUP_STEPS, ['name', 'ftp', 'weight', 'bike', 'gearing', 'trainer']);
assert.equal(stepLabel(0), 'Step 1 of 6');
const a = startAnswers({ ...DEFAULT_SETTINGS });
assert.deepEqual(a, { name: '', ftp: DEFAULT_SETTINGS.ftp, rampTest: false, kg: DEFAULT_SETTINGS.riderKg, bike: '', drivetrain: '' });
assert.deepEqual(startAnswers({ riderName: 'Ana', ftp: 210, riderKg: 61 }), { name: 'Ana', ftp: 210, rampTest: false, kg: 61, bike: '', drivetrain: '' });
assert.deepEqual(startAnswers(), { name: '', ftp: DEFAULT_SETTINGS.ftp, rampTest: false, kg: DEFAULT_SETTINGS.riderKg, bike: '', drivetrain: '' });
assert.equal(stepDone('name', a), true, 'the name can stay empty');
assert.equal(stepDone('ftp', { ...a, ftp: 223 }), true);
assert.equal(stepDone('ftp', { ...a, ftp: 20 }), false);
assert.equal(stepDone('ftp', { ...a, ftp: Number.NaN, rampTest: true }), true, "I don't know it");
assert.equal(stepDone('weight', { ...a, kg: 0 }), false);
assert.equal(stepDone('weight', { ...a, kg: 68.4 }), true);
assert.equal(stepDone('bike', a), false);
assert.equal(stepDone('bike', { ...a, bike: 'road-carbon' }), true);
assert.equal(stepDone('gearing', { ...a, drivetrain: 'nope' }), false);
assert.equal(stepDone('gearing', { ...a, drivetrain: 'zwift-24' }), true);
assert.equal(stepDone('trainer', a), true, 'the trainer check can be skipped');
ok('steps: one question each, only FTP, weight, bike and gearing must be answered');

// bikes: every weight preset, grouped, with its estimated weight; the bike it makes
const groups = bikeChoices();
assert.deepEqual(groups.map((g) => g.group), ['Road', 'Gravel and cyclocross', 'Mountain', 'Other']);
assert.deepEqual(groups.flatMap((g) => g.items.map((x) => x.id)).sort(), Object.keys(BIKE_PRESETS).sort());
for (const g of groups) for (const x of g.items) assert.ok(x.kg > 6 && x.kg < 20, `${x.id} ${x.kg}`);
const road = bikeFromPreset('road-carbon');
assert.deepEqual(Object.keys(road).sort(), ['bikeKg', 'bikeSpec', 'id', 'name', 'wheel']);
assert.equal(road.name, 'Carbon road');
assert.equal(road.wheel, 2.105);
assert.equal(bikeFromPreset('trail-aluminum').wheel, 2.32);
assert.equal(bikeFromPreset('gravel-carbon').wheel, 2.2);
assert.equal(wheelForType('hybrid'), 2.155);
assert.equal(wheelForType('cx'), 2.2);
assert.equal(bikeFromPreset('nope'), null);
ok('bikes: every preset, grouped, its weight and wheel');

// gearing: Zwift virtual first, then what fits the bike
const ids = (b) => gearingChoices(b).flatMap((g) => g.items.map((x) => x.id));
const groupsOf = (b) => gearingChoices(b).map((g) => g.group);
for (const b of ['road-carbon', 'trail-carbon', 'gravel-aluminum', 'hybrid-aluminum', '']) assert.equal(ids(b)[0], 'zwift-24', b);
assert.ok(groupsOf('trail-carbon').every((g) => g === 'Not sure' || g === 'Mountain bike'));
assert.ok(groupsOf('road-carbon').every((g) => g === 'Not sure' || g.startsWith('Road')));
assert.ok(groupsOf('gravel-carbon').includes('Gravel') && groupsOf('gravel-carbon').some((g) => g.startsWith('Road')));
assert.ok(groupsOf('hybrid-aluminum').includes('Gravel'));
for (const b of Object.keys(BIKE_PRESETS)) for (const id of ids(b)) assert.ok(DRIVETRAINS[id], `${b}: ${id}`);
assert.match(gearingChoices('road-carbon')[1].items[0].line, /^2x12, /);
ok('gearing: Zwift virtual first, then the presets that fit the bike');

// what it writes
const st = { ...DEFAULT_SETTINGS };
const out = setupSettings({ name: '  Ana  ', ftp: 223, rampTest: false, kg: 61.27, bike: 'xc-fs-carbon', drivetrain: 'mtb-1x12-shimano-32' }, st);
assert.equal(out.riderName, 'Ana');
assert.equal(out.ftp, 223);
assert.equal(out.riderKg, 61.3);
assert.equal(out.setup, 'done');
assert.equal(out.drivetrain, 'mtb-1x12-shimano-32');
assert.equal(out.shiftStyle, 'right', '1x: the shifter on the right');
assert.equal(out.customDrivetrain, null);
const after = { ...st, ...out };
assert.equal(garageOf(after).length, 1, 'the garage holds the one bike');
assert.equal(currentBike(after).name, 'Carbon XC full suspension (100 mm)');
assert.equal(after.bikeKg, currentBike(after).bikeKg);
assert.equal(after.wheelCirc, 2.32);
const ramp = setupSettings({ name: '', ftp: 400, rampTest: true, kg: 80, bike: 'road-aluminum', drivetrain: 'road-2x12-sram-48-35' }, { ...st, ftp: 170 });
assert.equal(ramp.ftp, 170, "a ramp test: FTP stays as it is until the test sets it");
assert.equal(ramp.shiftStyle, 'sram');
assert.equal(setupSettings({ name: '', ftp: 5, rampTest: false, kg: 0, bike: '', drivetrain: '' }, {}).ftp, DEFAULT_SETTINGS.ftp, 'out of range: the default');
const bare = setupSettings({ name: '', ftp: 200, rampTest: false, kg: 0, bike: '', drivetrain: '' }, {});
assert.equal(bare.riderKg, DEFAULT_SETTINGS.riderKg);
assert.ok(!('garage' in bare) && !('drivetrain' in bare), 'nothing picked: garage and gearing untouched');
ok('setupSettings: name, FTP, weight, the bike in use, the gearing and its shifting, the done flag');

// neutral defaults for everyone (launch session 5): no rider's own numbers, an empty garage
assert.equal(DEFAULT_SETTINGS.riderName, '');
assert.equal(DEFAULT_SETTINGS.ftp, 150);
assert.equal(DEFAULT_SETTINGS.riderKg, 75);
assert.equal(DEFAULT_SETTINGS.garage, null);
assert.equal(garageOf(DEFAULT_SETTINGS).length, 0);
assert.equal(DEFAULT_SETTINGS.setup, '');
ok('defaults: neutral, empty garage, first-run not done');

// starter block questions (launch session 6): the same panel, its own four steps
{
  assert.deepEqual(STARTER_STEPS, ['block', 'days', 'cap', 'start']);
  assert.equal(stepLabel(1, STARTER_STEPS.length), 'Step 2 of 4');
  assert.equal(stepLabel(1), `Step 2 of ${SETUP_STEPS.length}`);
  assert.deepEqual(startPick(null), { block: '', days: [], cap: 0, start: '' });
  assert.deepEqual(startPick({ starter: { block: 'climbing', start: '2026-11-30', end: '2026-12-27', days: ['Mon', 'Wed', 'Sun', 'Xyz'], maxMinutes: 60, at: '' } }),
    { block: '', days: [0, 2, 6], cap: 60, start: '' }, 'the last block\'s days and cap come back; the block itself is picked again');
  assert.equal(startPick({ starter: /** @type {any} */ ({ days: [], maxMinutes: 75 }) }).cap, 0);
  const p = { block: '', days: [], cap: 0, start: '' };
  assert.ok(!starterStepDone('block', p) && !starterStepDone('days', p) && !starterStepDone('cap', p) && !starterStepDone('start', p));
  assert.ok(starterStepDone('block', { ...p, block: 'ftp-builder' }));
  assert.ok(!starterStepDone('block', { ...p, block: 'nope' }));
  assert.ok(!starterStepDone('days', { ...p, days: [3] }), 'two days at least');
  assert.ok(starterStepDone('days', { ...p, days: [3, 5] }));
  assert.ok(starterStepDone('cap', { ...p, cap: 90 }) && !starterStepDone('cap', { ...p, cap: 30 }));
  assert.ok(starterStepDone('start', { ...p, start: 'monday' }) && !starterStepDone('start', { ...p, start: 'later' }));
  assert.deepEqual(toggleDay([4, 0], 2), [0, 2, 4]);
  assert.deepEqual(toggleDay([0, 2, 4], 2), [0, 4]);
  assert.deepEqual(starterChoices('block', '2026-11-30')[0].items.map((x) => x.id), Object.keys(BLOCKS));
  assert.deepEqual(starterChoices('cap', '2026-11-30')[0].items.map((x) => Number(x.id)), CAPS);
  const starts = starterChoices('start', '2026-11-30')[0].items;
  assert.deepEqual(starts.map((x) => x.id), ['today', 'monday']);
  assert.equal(starts[0].line, 'Mon, Nov 30');
  assert.equal(starts[1].line, 'Mon, Dec 7');
  for (const step of ['block', 'cap', 'start']) for (const x of starterChoices(step, '2026-11-30')[0].items) assert.ok(!/\u2014/.test(`${x.name} ${x.line}`));
  ok('starter questions: steps, the last block\'s days and cap, what each step needs, the day toggles, the choices');
}

console.log(`setup: ${n} tests passed`);
