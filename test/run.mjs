import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { parseIndoorBikeData, cmd, parseCyclingPower, CrankCadence } from '../js/ble/trainer.js';
import { decodeRideButtons, decodeProto } from '../js/ble/zwiftride.js';
import { hubCommand, ridingData, ZP_WHEEL } from '../js/ble/zwifthub.js';
import { parseHr } from '../js/ble/hr.js';
import { SimTrainer, SimHr } from '../js/ble/sim.js';
import { Session } from '../js/engine/session.js';
import { powerAt } from '../js/engine/physics.js';
import { parseZwo, flatten, totalDuration, estimateTSS, mainSet, isTrack, track, trackDist, trackHeight, trackClimbed, climbAhead } from '../js/engine/workout.js';
import { encodeActivity } from '../js/fit.js';
import { withDetail, profileSteps, DETAIL_MAX } from '../js/engine/climb.js';
import { steepestGrade } from '../js/engine/trainers.js';
import { gearList } from '../js/engine/drivetrain.js';
import fs from 'node:fs';
import { buildRide, loadSeries, loadNow, formLabel } from '../js/stats.js';
import { cleanWorkout } from '../js/mine.js';
import { setField } from '../js/builder.js';

const require = createRequire(import.meta.url);
const { Decoder, Stream } = require('@garmin/fitsdk');

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('ok -', name); };
const dv = (arr) => new DataView(new Uint8Array(arr).buffer);

test('FTMS indoor bike data', () => {
  // flags 0x0044: speed (bit0 clear), cadence, power
  const r = parseIndoorBikeData(dv([0x44, 0x00, 0xb8, 0x0b, 0xb4, 0x00, 0xfa, 0x00]));
  assert.equal(r.speedKmh, 30); assert.equal(r.cadence, 90); assert.equal(r.power, 250);
  // flags 0x0245 (more data set => no speed), cadence, power, hr
  const r2 = parseIndoorBikeData(dv([0x45, 0x02, 0xb4, 0x00, 0xfa, 0x00, 0x8c]));
  assert.equal(r2.speedKmh, undefined); assert.equal(r2.cadence, 90); assert.equal(r2.power, 250); assert.equal(r2.hr, 140);
});

test('settings changed mid-ride (pause screen): new bike applies, gear kept close, FTP and trim stay', () => {
  const trainer = new SimTrainer();
  const s = new Session({ trainer, settings: { ftp: 200, drivetrain: 'mtb-1x12-sram-32', bikeKg: 13.1, wheelCirc: 2.32, gradeTrim: 0.03 } });
  const dev = s.gb.ratio * s.s.wheelCirc;
  s.applySettings({ ftp: 250, drivetrain: 'road-2x12-shimano-52-36-1134', bikeKg: 8.1, wheelCirc: 2.105, gradeTrim: 0 });
  assert.equal(s.s.bikeKg, 8.1);
  assert.equal(s.bike.p.bikeKg, 8.1); // physics reads the same settings object
  assert.equal(s.gb.id, 'road-2x12-shimano-52-36-1134');
  assert.equal(s.s.wheelCirc, 2.105); // the bike's wheel, not the gearing's
  assert.ok(Math.abs(s.gb.ratio * 2.105 - dev) < 0.5, `development ${dev} -> ${s.gb.ratio * 2.105}`);
  assert.equal(s.s.ftp, 200);
  assert.equal(s.s.gradeTrim, 0.03);
  const gb = s.gb;
  s.applySettings({ bikeKg: 9 }); // same drivetrain: the gear doesn't move
  assert.equal(s.gb, gb);
  // gearing switched mid-ride (Nov 12): Zwift 24 rides on a road wheel whatever the bike, and the new gear is
  // the one with the closest development
  const before = s.gb.ratio * s.s.wheelCirc;
  s.applySettings({ drivetrain: 'zwift-24', wheelCirc: 2.32 });
  assert.equal(s.s.wheelCirc, 2.105);
  assert.ok(Math.abs(s.gb.ratio * 2.105 - before) < 0.3, `zwift ${before} -> ${s.gb.ratio * 2.105}`);
  s.applySettings({ drivetrain: 'mtb-1x12-sram-t-32' }); // back to a real 1x: the MTB wheel again
  assert.equal(s.s.wheelCirc, 2.32);
  assert.ok(Math.abs(s.gb.ratio * 2.32 - before) < 0.6, `mtb ${before} -> ${s.gb.ratio * 2.32}`);
});

test('FTMS commands', () => {
  assert.deepEqual([...cmd.setTargetPower(215)], [0x05, 0xd7, 0x00]);
  assert.deepEqual([...cmd.setSim(0.05)], [0x11, 0, 0, 0xf4, 0x01, 0, 0]);
  assert.deepEqual([...cmd.setSim(-0.031)], [0x11, 0, 0, 0xca, 0xfe, 0, 0]);
});

test('Cycling power + crank cadence', () => {
  const r = parseCyclingPower(dv([0x20, 0x00, 0xc8, 0x00, 0x0a, 0x00, 0x00, 0x04]));
  assert.equal(r.power, 200); assert.equal(r.crankRevs, 10); assert.equal(r.crankTime, 1024);
  const c = new CrankCadence(); c.update(10, 1024); assert.equal(Math.round(c.update(11, 1024 + 683)), 90);
});

test('HR parse', () => {
  assert.equal(parseHr(dv([0x00, 0x8f])), 143);
  assert.equal(parseHr(dv([0x01, 0x2c, 0x01])), 300);
});

test('Zwift Ride buttons', () => {
  const varint = (n) => { const o = []; while (n > 0x7f) { o.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); } o.push(n); return o; };
  const released = new Uint8Array([0x08, 0xff, 0xff, 0xff, 0xff, 0x0f]);
  assert.equal(decodeRideButtons(released).size, 0);
  const shiftUpR = new Uint8Array([0x08, ...varint(0xffffffff - 0x1000)]);
  assert.deepEqual([...decodeRideButtons(shiftUpR)], ['shiftUpR']);
  const aAndDown = new Uint8Array([0x08, ...varint(0xffffffff - 0x10 - 0x08)]);
  assert.deepEqual([...decodeRideButtons(aAndDown)].sort(), ['a', 'down']);
  // analog right paddle at -60 (zigzag 119), location 1
  const paddle = new Uint8Array([0x08, 0xff, 0xff, 0xff, 0xff, 0x0f, 0x1a, 0x04, 0x08, 0x01, 0x10, 119]);
  assert.deepEqual([...decodeRideButtons(paddle)], ['paddleR']);
});

function ride(session, trainer, hr, seconds, dt = 0.25) {
  for (let t = 0; t < seconds; t += dt) {
    trainer.step();
    hr.step(dt);
    session.tick(dt);
  }
}

test('Zwift trainer protocol: commands and riding data match the captured bytes', () => {
  const hx = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(' ');
  // Makinolo's KICKR CORE capture: Physical { gear 0, bike 6.41 kg, rider 76.2 kg }
  assert.equal(hx(hubCommand({ physical: { gearRatio: 0, bikeKg: 6.41, riderKg: 76.2 } })), '04 2a 08 10 00 20 81 05 28 c4 3b');
  // Simulation: 5% up, incline only (like qdomyos-zwift; with wind/CWa/Crr the KICKR CORE ignored the grade, Nov 20)
  const sim = decodeProto(hubCommand({ sim: { grade: 0.05 } }).slice(1));
  assert.equal(sim[0][0], 4);
  assert.deepEqual(decodeProto(sim[0][1]), [[2, 1000]]); // incline 500 zigzagged
  assert.deepEqual(decodeProto(decodeProto(hubCommand({ sim: { grade: 0.05, wind: 0, cwa: 0.51, crr: 0.004 } }).slice(1))[0][1]), [[1, 0], [2, 1000], [3, 5100], [4, 400]]);
  const down = decodeProto(decodeProto(hubCommand({ sim: { grade: -0.05 } }).slice(1))[0][1]);
  assert.deepEqual(down[0], [2, 999]); // -500 zigzagged
  // both in one message, gear 32x52
  const both = decodeProto(hubCommand({ sim: { grade: 0.2 }, physical: { gearRatio: 32 / 52, riderKg: 77, bikeKg: 12.5 } }).slice(1));
  assert.deepEqual(both.map((f) => f[0]), [4, 5]);
  assert.deepEqual(decodeProto(both[1][1]), [[2, 6154], [4, 1250], [5, 7700]]);
  // riding data capture: 190 W, 80 rpm
  const r = ridingData(new Uint8Array([0x08, 0xbe, 0x01, 0x10, 0x50, 0x18, 0xbd, 0x06, 0x20, 0x00, 0x28, 0xe2, 0xba, 0x01, 0x30, 0x8b, 0xeb, 0x01]));
  assert.equal(r.power, 190); assert.equal(r.cadence, 80); assert.equal(r.speedKmh, 8.29); assert.equal(r.hr, 0);
  assert.equal(ZP_WHEEL, 2.105);
});

test('Zwift protocol shifting: road grade + scaled gear go to the trainer, no trim, no FTMS grade', () => {
  const sent = [], ftms = [];
  const trainer = { data: { power: 250, cadence: 70, speedKmh: 12 }, zwiftShifting: true, setZwiftSim: (p) => sent.push(p), setGrade: (g) => ftms.push(g), setErg() {} };
  const wo = { name: 'Steep', steps: [{ dur: 600, grade: 20 }] };
  const s = new Session({ trainer, settings: { drivetrain: 'mtb-1x12-sram-32', riderKg: 77, bikeKg: 12.5, gradeTrim: 0.03 }, workout: wo });
  s.start();
  const dev0 = s.devEst.dev;
  for (let i = 0; i < 4 * 60; i++) s.tick(0.25);
  assert.equal(ftms.length, 0);
  const last = sent.at(-1);
  assert.ok(Math.abs(last.grade - 0.2) < 1e-9, `grade ${last.grade}`);
  assert.ok(Math.abs(last.gearRatio - s.ratio * (s.s.wheelCirc / ZP_WHEEL)) < 1e-9);
  assert.equal(last.riderKg, 77); assert.equal(last.bikeKg, 12.5);
  assert.equal(s.maxed, false);
  assert.equal(s.devEst.dev, dev0); // the trainer's speed is virtual here: don't learn the real gear from it
  assert.equal(s.samples.at(-1).zp, 1); assert.equal(s.samples.at(-1).trim, undefined);
  // shifting changes the ratio that goes out
  const r0 = last.gearRatio;
  s.shift(-1); s.tick(0.25);
  assert.ok(sent.at(-1).gearRatio < r0, 'easier gear goes out');
  // setting 'app': back to FTMS grades
  s.s.trainerShifting = 'app';
  s.tick(0.25);
  assert.equal(ftms.length, 1);
});

test('Virtual gearbox: trainer power matches virtual bike physics', () => {
  // the "real" trainer differs from the app defaults; the app must learn it
  const trainer = new SimTrainer({ realDev: 5.4, trainerMass: 82 });
  const hr = new SimHr(trainer);
  const s = new Session({ trainer, hr, settings: { riderKg: 77, bikeKg: 9, drivetrain: 'zwift-24' } });
  s.gradeOffset = 0.06;
  s.start();
  trainer.riderPower = 220;
  ride(s, trainer, hr, 900);
  const v = s.bike.v, p = trainer.data.power;
  const expected = powerAt(v, s.grade, s.s);
  console.log(`   gear ${s.gb.label}, cadence ${trainer.data.cadence.toFixed(0)}, speed ${(v * 3.6).toFixed(1)} km/h, trainer ${p} W, physics ${expected.toFixed(0)} W, learned dev ${s.devEst.dev.toFixed(2)} trim ${(s.gOff*100).toFixed(1)}%`);
  assert.ok(Math.abs(s.devEst.dev - 5.4) < 0.1, 'learns real development');
  assert.ok(Math.abs(p - expected) / expected < 0.08, 'trainer power within 8% of physics');
  // shifting harder at the same power lowers cadence
  const cadBefore = trainer.data.cadence;
  for (let i = 0; i < 4; i++) s.shift(+1);
  ride(s, trainer, hr, 20);
  assert.ok(trainer.data.cadence < cadBefore * 0.9, `harder gear lowers cadence (${cadBefore.toFixed(0)} -> ${trainer.data.cadence.toFixed(0)})`);
  // speed at that power on 6% matches real-world physics (~13-14 km/h for 220 W, 86 kg)
  assert.ok(v * 3.6 > 11 && v * 3.6 < 16);
});

test('ERG workout, skip, lap, FIT export decodes', () => {
  const wo = JSON.parse(fs.readFileSync(new URL('../workouts/vo2-5x4-110.json', import.meta.url)));
  const segs = flatten(wo);
  assert.ok(segs.length > 5);
  const trainer = new SimTrainer();
  const hr = new SimHr(trainer);
  const s = new Session({ trainer, hr, settings: { ftp: 200 }, workout: wo });
  s.start();
  ride(s, trainer, hr, 120);
  assert.equal(trainer.mode, 'erg');
  assert.equal(trainer.erg, Math.round(200 * (segs[0].from + (segs[0].to - segs[0].from) * (120 / segs[0].dur))));
  // trainer speed in ERG: speed and distance come from the trainer, not road physics
  assert.ok(Math.abs(s.bike.v - trainer.data.speedKmh / 3.6) < 0.01, 'ERG speed = trainer speed');
  s.toggleErg();
  assert.equal(s.ergOff, true);
  s.skip();
  assert.equal(s.ergOff, true, 'ERG off stays off across intervals until the rider turns it on');
  s.toggleErg();
  ride(s, trainer, hr, 60);
  s.bump(+1);
  ride(s, trainer, hr, 30);
  s.finish();
  const bytes = encodeActivity(s.samples, s.laps, { tss: 50 });
  const dec = new Decoder(Stream.fromByteArray(bytes));
  assert.ok(dec.isFIT() && dec.checkIntegrity(), 'FIT integrity');
  const { messages, errors } = dec.read();
  assert.equal(errors.length, 0, JSON.stringify(errors));
  assert.equal(messages.recordMesgs.length, s.samples.length);
  // one lap per interval ridden (skips included), nothing extra
  const intervals = new Set(s.samples.map((x) => x.si)).size;
  assert.ok(intervals >= 2);
  assert.equal(messages.lapMesgs.length, intervals);
  const ses = messages.sessionMesgs[0];
  assert.equal(ses.sport, 'cycling'); assert.equal(ses.subSport, 'virtualActivity');
  assert.ok(ses.avgPower > 100 && ses.avgHeartRate > 60);
  console.log(`   ${s.samples.length} records, avg ${ses.avgPower} W, NP ${ses.normalizedPower}, HR ${ses.avgHeartRate}, ${ses.totalDistance.toFixed(0)} m`);
});

test('All library workouts parse', () => {
  const idx = JSON.parse(fs.readFileSync(new URL('../workouts/index.json', import.meta.url)));
  for (const f of idx.workouts) {
    const w = JSON.parse(fs.readFileSync(new URL(`../workouts/${f}`, import.meta.url)));
    const segs = flatten(w);
    assert.ok(segs.every((x) => x.dur > 0 && (x.kind === 'sim' || (x.from > 0 && x.from < 2))), f);
    console.log(`   ${w.name}: ${(totalDuration(w) / 60).toFixed(0)} min, TSS ~${estimateTSS(w)}`);
  }
});

test('ZWO import', () => {
  const zwo = `<workout_file><name>Test ZWO</name><description>d</description><workout>
    <Warmup Duration="600" PowerLow="0.4" PowerHigh="0.75"/>
    <IntervalsT Repeat="3" OnDuration="60" OffDuration="60" OnPower="1.2" OffPower="0.5"><textevent timeoffset="0" message="Go!"/><textevent timeoffset="130" message="Rep 2 halfway"/><textevent timeoffset="70" message="Rest"/></IntervalsT>
    <SteadyState Duration="300" Power="0.7" Cadence="85"/>
    <FreeRide Duration="120"/>
    <Cooldown Duration="300" PowerLow="0.6" PowerHigh="0.4"/></workout></workout_file>`;
  const w = parseZwo(zwo);
  const segs = flatten(w);
  assert.equal(w.name, 'Test ZWO');
  assert.equal(segs.length, 1 + 6 + 1 + 1 + 1);
  assert.deepEqual(segs[1].msgs, [{ t: 0, text: 'Go!' }]);
  assert.deepEqual(segs[2].msgs, [{ t: 10, text: 'Rest' }]);
  assert.deepEqual(segs[3].msgs, [{ t: 10, text: 'Rep 2 halfway' }]);
  assert.equal(segs[5].msgs.length, 0);
  assert.equal(totalDuration(w), 600 + 360 + 300 + 120 + 300);
});

test('builder fields: a good value is stored, a bad one leaves the step as it was', () => {
  const s = { dur: 600, power: 0.75 };
  assert.equal(setField(s, 'pct', '85,5'), true); assert.equal(s.power, 0.855);
  assert.equal(setField(s, 'pct', '301'), false); assert.equal(s.power, 0.855);
  assert.equal(setField(s, 'len', '1:00:00'), true); assert.equal(s.dur, 3600);
  assert.equal(setField(s, 'len', '6:00:01'), false); assert.equal(s.dur, 3600);
  assert.equal(setField(s, 'cadence', '80 - 90'), true); assert.equal(s.cadence, '80-90');
  assert.equal(setField(s, 'cadence', '95'), true); assert.equal(s.cadence, 95);
  assert.equal(setField(s, 'cadence', 'fast'), false); assert.equal(s.cadence, 95);
  assert.equal(setField(s, 'cadence', ''), true); assert.equal('cadence' in s, false);
  assert.equal(setField(s, 'label', '  Tempo '), true); assert.equal(s.label, '  Tempo ');
  assert.equal(setField(s, 'label', '  '), true); assert.equal('label' in s, false);
  assert.equal(setField(s, 'messages', '0:30 Go\n0:40'), false); assert.equal('messages' in s, false);
  assert.equal(setField(s, 'messages', '0:30 Go'), true); assert.deepEqual(s.messages, [{ at: 30, text: 'Go' }]);
  assert.equal(setField(s, 'watts', '251.4'), true); assert.equal(s.watts, 251);
  const km = { dist: 1500, grade: 6 };
  assert.equal(setField(km, 'len', '2,25'), true); assert.equal(km.dist, 2250);
  assert.equal(setField(km, 'grade', '25.5'), false); assert.equal(km.grade, 6);
  const r = { repeat: 3, steps: [] };
  assert.equal(setField(r, 'repeat', '2.5'), false); assert.equal(setField(r, 'repeat', '6'), true); assert.equal(r.repeat, 6);
  assert.equal(setField(r, 'constructor', 'x'), true); // unknown fields count as valid and change nothing
  assert.deepEqual(r, { repeat: 6, steps: [] });
});

test('ZWO import: XML escapes in the name, description and messages are decoded', () => {
  const w = parseZwo(`<workout_file><name>Over &amp; unders</name><description>Z2 &lt; 75%, &quot;easy&quot;</description><workout>
    <SteadyState Duration="60" Power="0.6"><textevent timeoffset="5" message="Don&apos;t stop &#8212; ok &#x2764;&amp;lt;"/></SteadyState></workout></workout_file>`);
  assert.equal(w.name, 'Over & unders');
  assert.equal(w.id, 'zwo-over-amp-unders'); // same id as before the fix: a re-import doesn't duplicate the workout
  assert.equal(w.description, 'Z2 < 75%, "easy"');
  assert.deepEqual(w.steps[0].messages, [{ at: 5, text: "Don't stop \u2014 ok \u2764&lt;" }]);
  assert.equal(parseZwo('<workout_file><name>a &#0; &bogus; &#xFFFFFF;</name></workout_file>').name, 'a &#0; &bogus; &#xFFFFFF;');
});

{
  const { msgTime, parseMessageLines, formatMessageLines, fillMessage } = await import('../js/engine/workout.js');
  assert.equal(msgTime(0, 240), 0); assert.equal(msgTime(-30, 240), 210); assert.equal(msgTime('50%', 240), 120);
  assert.equal(msgTime(999, 240), 239); assert.equal(msgTime(-999, 240), 0);
  const w = { steps: [{ dur: 60, power: 0.5, messages: [{ at: -10, text: 'b' }, { text: 'a' }] },
    { repeat: 3, steps: [{ dur: 30, power: 1.1, messages: [{ at: '50%', text: 'Rep {rep} of {of}, {left} left, hold {watts}' }, { at: -5, rep: 'last', text: 'Last one' }, { rep: [1, 2], text: 'early' }] }, { dur: 20, power: 0.5 }] }] };
  const segs = flatten(w, 200);
  assert.deepEqual(segs[0].msgs.map((m) => m.text), ['a', 'b'], 'sorted by time');
  assert.equal(segs[1].msgs.length, 2); assert.equal(segs[5].msgs.length, 2);
  assert.deepEqual(segs[5].msgs.map((m) => m.text), ['Rep {rep} of {of}, {left} left, hold {watts}', 'Last one']);
  assert.equal(fillMessage(segs[5].msgs[0].text, { seg: segs[5], watts: 219.6, ftp: 200 }), 'Rep 3 of 3, 0 left, hold 220');
  // a ride fires each once, in order, with the live target
  const trainer = new SimTrainer(); const hr = new SimHr(trainer);
  const s = new Session({ trainer, hr, settings: { ftp: 200 }, workout: w });
  const got = []; s.on('message', (t) => got.push([Math.round(s.elapsed), t]));
  s.start(); trainer.ergCadence = 90; ride(s, trainer, hr, 60 + 3 * 50 + 2);
  assert.deepEqual(got.map((g) => g[1]), ['a', 'b', 'early', 'Rep 1 of 3, 2 left, hold 220', 'early', 'Rep 2 of 3, 1 left, hold 220', 'Rep 3 of 3, 0 left, hold 220', 'Last one']);
  assert.ok(Math.abs(got[1][0] - 50) <= 1 && Math.abs(got.at(-1)[0] - (60 + 100 + 25)) <= 1, JSON.stringify(got));
  // skipping a step drops its messages
  const s2 = new Session({ trainer: new SimTrainer(), hr: null, settings: {}, workout: w });
  const got2 = []; s2.on('message', (t) => got2.push(t));
  s2.start(); s2.tick(0.25); s2.skip(); s2.skip(); s2.tick(0.25);
  assert.deepEqual(got2, ['a']);
  // builder text form round-trips
  const { messages, bad } = parseMessageLines('Welcome\n-0:30 Thirty seconds\nlast -10s Empty the tank\nrep 2: 50% Halfway\n1:15: colon ok\n\n-0:20');
  assert.deepEqual(messages, [{ text: 'Welcome' }, { at: -30, text: 'Thirty seconds' }, { at: -10, rep: 'last', text: 'Empty the tank' }, { at: '50%', rep: 2, text: 'Halfway' }, { at: 75, text: 'colon ok' }]);
  assert.deepEqual(bad, [7]);
  assert.equal(formatMessageLines(messages), 'Welcome\n-0:30 Thirty seconds\nlast -0:10 Empty the tank\nrep 2 50% Halfway\n1:15 colon ok');
  assert.deepEqual(parseMessageLines(formatMessageLines(messages)).messages, messages);
  const lists = [{ rep: [2, 3, 4], text: 'Rep {rep}' }, { at: -60, rep: 'first', text: 'x' }];
  assert.equal(formatMessageLines(lists), 'rep 2,3,4: Rep {rep}\nfirst -1:00 x');
  assert.deepEqual(parseMessageLines('Last step. Go\nRep 1. Settle\n0:00 last: plain\n30s Last 15 seconds').messages, [{ text: 'Last step. Go' }, { text: 'Rep 1. Settle' }, { text: 'last: plain' }, { at: 30, text: 'Last 15 seconds' }]);
  assert.deepEqual(parseMessageLines(formatMessageLines(lists)).messages, lists);
  // every library workout's messages survive the builder's text form
  for (const f of fs.readdirSync(new URL('../workouts/', import.meta.url)).filter((x) => x.endsWith('.json') && x !== 'index.json')) {
    const walk = (steps) => steps.forEach((st) => st.steps ? walk(st.steps) : st.messages && assert.deepEqual(parseMessageLines(formatMessageLines(st.messages)).messages, st.messages, f));
    walk(JSON.parse(fs.readFileSync(new URL(`../workouts/${f}`, import.meta.url))).steps);
  }
  console.log('ok - timed messages (times, reps, placeholders, skip, builder lines)');
}

test('slope workout as a road: elevation, position, climb ahead', () => {
  const w = JSON.parse(fs.readFileSync(new URL('../workouts/sim-hill-repeats-1500.json', import.meta.url)));
  const segs = flatten(w);
  assert.ok(isTrack(segs));
  assert.ok(!isTrack(flatten({ steps: [{ dur: 60, power: 0.5 }, { dur: 60, grade: 5 }] })), 'mixed ERG + slope stays bars');
  const tr = track(segs);
  const climb = tr.parts[1];
  assert.equal(climb.d1 - climb.d0, 1500); // distance steps keep their length
  assert.ok(Math.abs(climb.h1 - climb.h0 - 90) < 1e-9); // 1.5 km at 6%
  const warm = tr.parts[0];
  assert.ok(warm.d1 > 3000 && warm.d1 < 6000, `10 min warm-up at 1% ~4.6 km, got ${warm.d1}`);
  assert.ok(Math.abs(tr.ascent - (450 + warm.d1 * 0.01)) < 1e-6);
  // halfway through the first climb on the time axis = halfway along it on the road
  const mid = segs[1].start + segs[1].dur / 2;
  assert.ok(Math.abs(trackDist(tr, segs, mid) - (climb.d0 + 750)) < 1e-6);
  assert.ok(Math.abs(trackHeight(tr, climb.d0 + 750) - (climb.h0 + 45)) < 1e-6);
  assert.equal(trackDist(tr, segs, 1e9), tr.D);
  const c = climbAhead(tr, segs, 1, climb.d0 + 1000);
  assert.ok(Math.abs(c.m - 500) < 1e-6 && Math.abs(c.rise - 30) < 1e-6);
  assert.ok(Math.abs(trackClimbed(tr, climb.d0 + 1000) - (warm.h1 + 60)) < 1e-6);
  // consecutive uphill stretches are one climb; a descent lowers the road
  const roll = flatten({ steps: [{ dist: 1000, grade: 2 }, { dist: 500, grade: 4 }, { dist: 1000, grade: -2 }] });
  const rt = track(roll);
  assert.equal(climbAhead(rt, roll, 0, 0).m, 1500);
  assert.ok(Math.abs(rt.parts[2].h1 - 20) < 1e-9 && Math.abs(rt.hi - 40) < 1e-9 && Math.abs(rt.ascent - 40) < 1e-9);
});

test('real climbs: profile cut at every detail level', () => {
  for (const id of ['climb-el-durazno', 'climb-farellones', 'climb-antenas-chicureo', 'climb-antenas-la-dehesa']) {
    const w = JSON.parse(fs.readFileSync(new URL(`../workouts/${id}.json`, import.meta.url)));
    const p = w.profile, rise = p.elev.at(-1) - p.elev[0];
    // the file's own steps are the default cut (tools/climb.mjs), so tools that only read steps agree with the app
    assert.deepEqual(withDetail(w).steps, w.steps, `${id}: steps out of date, run node tools/climb.mjs`);
    let prev = Infinity;
    for (let lv = 1; lv <= DETAIL_MAX; lv++) {
      const st = profileSteps(p, lv);
      const len = st.reduce((a, s) => a + s.dist, 0), up = st.reduce((a, s) => a + (s.dist * s.grade) / 100, 0);
      assert.ok(Math.abs(len - p.length) <= 5, `${id} lv${lv}: length ${len} vs ${p.length}`);
      assert.ok(Math.abs(up - rise) < Math.max(3, rise * 0.01), `${id} lv${lv}: rise ${up} vs ${rise}`);
      const gridLen = [25, 50, 100, 150, 300, 500][lv - 1];
      // every boundary sits on the grid, and no two neighbours are within the merge margin
      let at = 0;
      for (const s of st) { assert.ok(Math.abs(Math.round(at / gridLen) * gridLen - at) <= 5 || at === 0, `${id} lv${lv}: boundary ${at} off the ${gridLen} m grid`); at += s.dist; }
      for (let k = 0; k < st.length - 1; k++) assert.ok(Math.abs(st[k].grade - st[k + 1].grade) > 0.9, `${id} lv${lv}: neighbours ${st[k].grade} and ${st[k + 1].grade} should have merged`);
      assert.ok(st.length <= prev, `${id} lv${lv}: ${st.length} steps, more than the finer level's ${prev}`);
      prev = st.length;
      assert.ok(isTrack(flatten({ steps: st })));
    }
    assert.equal(withDetail(w, 99).detail, DETAIL_MAX);
    assert.equal(withDetail({ steps: [] }, 3).steps.length, 0, 'no profile: unchanged');
  }
});

test('virtual shifting: steepest grade each gear can ride inside the trainer range', () => {
  const s = { riderKg: 77, bikeKg: 9, crr: 0.004, trainerMassKg: 75, realDev: 5.1, maxSendGrade: 0.16 };
  // 32x52 on a 29 x 2.4: the trainer only needs ~28% of the road force, so far steeper than 16% fits
  const easy = steepestGrade((32 / 52) * 2.32, s);
  assert.ok(easy > 0.5 && easy < 0.65, `32x52 holds ${easy}`);
  // a gear matching the trainer's own development: just under 16% (rider + bike heavier than the trainer's 75 kg)
  const same = steepestGrade(5.1, s);
  assert.ok(same > 0.13 && same < 0.14, `1:1 holds ${same}`);
  assert.equal(steepestGrade(0.1, s), Infinity);
  const g = gearList({ rings: [32], cogs: [10, 12, 14, 16, 18, 21, 24, 28, 32, 36, 42, 52], wheel: 2.32 });
  assert.equal(g.length, 12);
  assert.equal(g[0].label, '32\u00d752');
  assert.ok(g.every((x, i) => !i || x.dev >= g[i - 1].dev));
  const z = gearList('zwift-24');
  assert.equal(z.length, 24);
  assert.ok(z.every((x) => x.dev > 0));
});

import { BIKE_PRESETS, BIKE_TYPES, presetSpec, cleanSpec, estimateBikeKg, bikePresetFor } from '../js/engine/bikes.js';
{
  // presets land where real bikes do (mid-range build unless noted)
  const kg = (id, b = 'mid') => estimateBikeKg(presetSpec(id, b));
  assert.equal(kg('road-carbon', 'high'), 6.9);
  assert.equal(kg('road-carbon'), 7.9);
  assert.ok(kg('road-aluminum') > kg('road-carbon') && kg('road-steel') > kg('road-aluminum'));
  assert.ok(kg('xc-ht-carbon') < kg('xc-fs-carbon') && kg('xc-fs-carbon') < kg('downcountry-carbon'));
  assert.ok(kg('downcountry-carbon') > 11 && kg('downcountry-carbon') < 12);
  assert.ok(kg('trail-carbon') < kg('enduro-carbon') && kg('enduro-carbon') < kg('dh-aluminum'));
  for (const id of Object.keys(BIKE_PRESETS)) {
    for (const b of ['entry', 'mid', 'high']) { const w = kg(id, b); assert.ok(w > 6 && w < 21, `${id} ${b} ${w}`); }
    assert.ok(kg(id, 'entry') > kg(id) && kg(id) > kg(id, 'high'), id);
    assert.equal(bikePresetFor(presetSpec(id, 'high')), id, `${id} is the only preset with its spec`);
  }
  // drop-bar bikes have no travel; MTB travel defaults to the type's and is clamped
  assert.deepEqual(cleanSpec({ type: 'gravel', front: 40 }), { type: 'gravel', material: 'carbon', front: 0, rear: 0, build: 'mid' });
  assert.equal(cleanSpec({ type: 'trail' }).front, BIKE_TYPES.trail.front);
  assert.equal(cleanSpec({ type: 'enduro', front: 999, rear: -5 }).front, 220);
  assert.equal(cleanSpec({ type: 'enduro', rear: -5 }).rear, 0);
  assert.equal(cleanSpec({ type: 'nope', material: 'wood' }).type, 'road');
  // more travel weighs more; a rigid fork is lighter than any suspension fork
  const t = (front, rear) => estimateBikeKg({ type: 'xc', front, rear });
  assert.ok(t(0, 0) < t(100, 0) && t(100, 0) < t(100, 100) && t(100, 100) < t(140, 140));
  assert.equal(bikePresetFor({ type: 'xc', front: 110, rear: 100 }), null);
  console.log('ok - bike weight presets and estimate');
}

import { BIKE_MODELS, DEFAULT_GARAGE, garageOf, currentBike, selectBike, cleanBike, newBikeId, bikeLine, bikeFromModel, BUILTIN_GEARINGS, gearingsOf, myGearings, currentGearing, selectGearing, selectPreset, presetStyle, gearingLine, gearingName, cleanGearing, migrateGarage } from '../js/engine/garage.js';
import { DRIVETRAINS as DTS, Gearbox as GB } from '../js/engine/drivetrain.js';
{
  // built-in bikes: real drivetrains (their stock gearing), maker's weights, tire sizes
  for (const [k, m] of Object.entries(BIKE_MODELS)) { assert.ok(DTS[m.drivetrain], k); assert.ok(m.bikeKg > 6 && m.bikeKg < 20, k); assert.ok(m.wheel > 2 && m.wheel < 2.4, k); }
  const lux = DTS['mtb-1x12-sram-t-32'], aero = DTS['road-2x12-shimano-52-36-1134'];
  assert.deepEqual(lux.rings, [32]); assert.deepEqual(lux.cogs, [10, 12, 14, 16, 18, 21, 24, 28, 32, 38, 44, 52]); assert.equal(lux.wheel, 2.32);
  assert.deepEqual(aero.rings, [36, 52]); assert.equal(aero.cogs.at(-1), 34);
  // a bike is weight and wheel (Nov 12)
  const MODELS = Object.keys(BIKE_MODELS).map((m) => bikeFromModel(m));
  assert.equal(bikeLine(MODELS[0]), '13.1 kg · 29 x 2.4');
  assert.equal(bikeLine(MODELS[1]), '8.1 kg · 700 x 25c');
  assert.ok(!('drivetrain' in MODELS[0]));
  // a new rider's garage is empty (launch session 5: Agustín's two Canyons were everyone's default); junk and
  // duplicates are dropped
  assert.deepEqual(DEFAULT_GARAGE, []);
  assert.equal(garageOf({}).length, 0);
  assert.equal(garageOf({ garage: null }).length, 0);
  assert.equal(garageOf({ garage: [] }).length, 0);
  assert.equal(garageOf({ garage: MODELS }).length, 2);
  assert.equal(garageOf({ garage: [MODELS[0], MODELS[0], { name: 'no id' }, null] }).length, 1);
  assert.equal(cleanBike({ id: 'c', bikeKg: 11.04, wheel: 2.2 }).bikeKg, 11);
  assert.equal(cleanBike({ id: 'c', wheel: 9 }).wheel, 2.105); // nonsense wheel: road
  // older bikes (with gearing) take their wheel from it
  assert.equal(cleanBike({ id: 'c', drivetrain: 'custom', customDrivetrain: { rings: [40], cogs: [10, 12, 14, 16, 18], wheel: 2.2 } }).wheel, 2.2);
  assert.equal(cleanBike({ id: 'c', drivetrain: 'mtb-1x12-shimano-32' }).wheel, 2.32);
  // picking a bike sets weight and wheel, never the gearing; '' or an unknown id puts no bike in use
  let st = { drivetrain: 'zwift-24', shiftStyle: 'sram', bikeKg: 9, bikeSpec: { type: 'road' }, wheelCirc: 2.105, garage: MODELS, bike: '' };
  assert.equal(currentBike(st), null);
  st = { ...st, ...selectBike(st, 'canyon-lux-trail-cf-7') };
  assert.equal(st.bikeKg, 13.1); assert.equal(st.bikeSpec, null); assert.equal(st.wheelCirc, 2.32);
  assert.equal(st.drivetrain, 'zwift-24'); assert.equal(st.shiftStyle, 'sram');
  assert.equal(currentBike(st).name, 'Canyon Lux Trail CF 7');
  assert.deepEqual(selectBike(st, 'nope'), { bike: '' });
  // ids
  assert.equal(newBikeId(MODELS), 'bike');
  assert.equal(newBikeId(DEFAULT_GARAGE), 'bike');
  assert.equal(newBikeId([{ id: 'bike' }, { id: 'bike-2' }]), 'bike-3');
  assert.equal(bikeFromModel('nope'), null);
  console.log('ok - bike garage');
}
{
  // gearings: the two Canyons' stock drivetrains and Zwift's virtual 24, then the rider's own
  assert.deepEqual(BUILTIN_GEARINGS.map((g) => g.id), ['canyon-lux-trail-cf-7', 'canyon-aeroad-cf-slx-7-di2', 'zwift-24']);
  assert.equal(gearingLine(BUILTIN_GEARINGS[0]), '1x12, 32 + 10-52');
  assert.equal(gearingLine(BUILTIN_GEARINGS[1]), '2x12, 52/36 + 11-34');
  assert.equal(gearingLine(BUILTIN_GEARINGS[2]), '24 virtual gears');
  let st = { drivetrain: 'road-2x12-shimano-50-34', shiftStyle: 'sram', gearings: null };
  assert.equal(gearingsOf(st).length, 3);
  assert.equal(currentGearing(st), null);
  assert.equal(gearingName(st), 'Shimano 12s, 50/34 + 11-34'); // a loose preset goes by its own name
  // picking one sets teeth and shifting
  st = { ...st, ...selectGearing(st, 'canyon-lux-trail-cf-7') };
  assert.equal(st.drivetrain, 'mtb-1x12-sram-t-32'); assert.equal(st.shiftStyle, 'right');
  assert.equal(currentGearing(st).id, 'canyon-lux-trail-cf-7'); assert.equal(gearingName(st), 'Lux Trail CF 7');
  st = { ...st, ...selectGearing(st, 'canyon-aeroad-cf-slx-7-di2') };
  assert.equal(st.shiftStyle, 'shimano');
  assert.deepEqual(selectGearing(st, 'nope'), {});
  // presets from the full list: the brand's style on a 2x, the current side on a 1x
  assert.equal(presetStyle('road-2x12-sram-48-35', 'shimano'), 'sram');
  assert.equal(presetStyle('gravel-2x12-grx-48-31', 'sram'), 'shimano');
  assert.equal(presetStyle('mtb-1x12-shimano-32', 'left'), 'left');
  assert.equal(presetStyle('mtb-1x12-shimano-32', 'shimano'), 'right');
  assert.deepEqual(selectPreset(st, 'road-2x11-shimano-52-36'), { drivetrain: 'road-2x11-shimano-52-36', customDrivetrain: null, shiftStyle: 'shimano' });
  // your own gearing: custom teeth, its own shifting, matched by teeth; a 2x style on a 1x reads as the right side
  const mine = { id: 'gearing', name: 'Gravel 1x', drivetrain: 'custom', customDrivetrain: { rings: [40], cogs: [10, 12, 14, 16, 18, 21, 24, 28, 32, 36, 40, 44] }, shiftStyle: 'shimano' };
  assert.equal(cleanGearing(mine).shiftStyle, 'right');
  assert.equal(cleanGearing({ ...mine, customDrivetrain: { rings: [40], cogs: [10] } }), null);
  st = { ...st, gearings: [mine, mine, { ...mine, id: 'zwift-24' }] }; // duplicates and built-in ids are dropped
  assert.equal(myGearings(st).length, 1);
  st = { ...st, ...selectGearing(st, 'gearing') };
  assert.equal(st.drivetrain, 'custom'); assert.equal(currentGearing(st).id, 'gearing'); assert.equal(gearingLine(st), '1x12, 40 + 10-44');
  assert.equal(new GB(st.customDrivetrain).label, '40x18'); // rides like any drivetrain
  console.log('ok - gearings');
}
{
  // bikes saved before the split (Nov 12): custom bikes' gearings become the rider's own, bikes keep weight and wheel
  const old = {
    drivetrain: 'custom', customDrivetrain: { rings: [38], cogs: [10, 12, 14, 16, 18, 21, 24, 28, 32, 36, 42, 50], wheel: 2.2 }, shiftStyle: 'left', bike: 'bike',
    garage: [
      { id: 'canyon-lux-trail-cf-7', name: 'Canyon Lux Trail CF 7', model: 'canyon-lux-trail-cf-7', drivetrain: 'mtb-1x12-sram-t-32', customDrivetrain: null, shiftStyle: 'right', bikeKg: 13.1, bikeSpec: null },
      { id: 'bike', name: 'Gravel', drivetrain: 'custom', customDrivetrain: { rings: [38], cogs: [10, 12, 14, 16, 18, 21, 24, 28, 32, 36, 42, 50], wheel: 2.2 }, shiftStyle: 'left', bikeKg: 9.6, bikeSpec: null },
      { id: 'bike-2', name: 'Zwifty', drivetrain: 'zwift-24', shiftStyle: 'sram', bikeKg: 8, bikeSpec: null },
    ],
  };
  const m = migrateGarage(old);
  assert.equal(m.gearings.length, 1);
  assert.deepEqual(m.gearings[0], { id: 'g-bike', name: 'Gravel', drivetrain: 'custom', customDrivetrain: { rings: [38], cogs: [10, 12, 14, 16, 18, 21, 24, 28, 32, 36, 42, 50], wheel: 2.2 }, shiftStyle: 'left' });
  assert.deepEqual(m.garage.map((b) => [b.id, b.wheel, 'drivetrain' in b]), [['canyon-lux-trail-cf-7', 2.32, false], ['bike', 2.2, false], ['bike-2', 2.105, false]]);
  const after = { ...old, ...m };
  assert.equal(currentGearing(after).id, 'g-bike'); // the gearing in use doesn't change
  assert.equal(migrateGarage(after), null); // once is enough
  assert.equal(migrateGarage({ garage: null }), null);
  console.log('ok - garage moved to the bike / gearing split');
}
import { cassette, simpleSpec, wheelFor, GEAR_COUNTS, COG_MINS, COG_MAXES } from '../js/engine/drivetrain.js';
{
  // real cassettes when they exist
  assert.deepEqual(cassette(12, 10, 52), [10, 12, 14, 16, 18, 21, 24, 28, 32, 38, 44, 52]);
  assert.deepEqual(cassette(12, 11, 34), [11, 12, 13, 14, 15, 17, 19, 21, 24, 27, 30, 34]);
  assert.deepEqual(cassette(11, 11, 28), [11, 12, 13, 14, 15, 17, 19, 21, 23, 25, 28]);
  // otherwise growing steps, strictly increasing, ends right
  for (const gc of GEAR_COUNTS) for (const mn of COG_MINS) for (const mx of COG_MAXES) {
    const n = Number(gc.split('x')[1]), c = cassette(n, mn, mx);
    if (mx - mn + 1 < n) { assert.equal(c, null); continue; }
    assert.equal(c.length, n); assert.equal(c[0], mn); assert.equal(c.at(-1), mx);
    assert.ok(c.every((t, i) => !i || t > c[i - 1]), `${gc} ${mn}-${mx}`);
  }
  // the two garage bikes come back out of the simple editor as their presets
  const lux = simpleSpec({ count: '1x12', rings: [32], min: 10, max: 52 }).spec;
  assert.equal(presetFor(lux), 'mtb-1x12-sram-t-32');
  const aero = simpleSpec({ count: '2x12', rings: [52, 36], min: 11, max: 34 }).spec;
  assert.equal(presetFor(aero), 'road-2x12-shimano-52-36-1134');
  assert.equal(wheelFor([40], cassette(12, 10, 44)), 2.2);
  assert.ok(simpleSpec({ count: '2x12', rings: [50], min: 11, max: 34 }).error);
  assert.ok(simpleSpec({ count: '1x12', rings: [32], min: 13, max: 21 }).error);
  console.log('ok - simple gearing editor');
}

test('steep grade at the trainer ceiling: no wound-up trim, no freewheel while grinding', () => {
  // Nov 11: 20% in 32x14 maxed the trainer; after shifting to 32x52 it stayed maxed (wound-up trim), and grinding
  // at 20-30 rpm the resistance dropped to nothing when the cadence reading blinked to 0.
  class Fixed extends SimTrainer { step() { this.data = { power: this.p, cadence: this.c, speedKmh: (this.c / 60) * 5.1 * 3.6 }; } }
  const t = new Fixed(); t.p = 230; t.c = 40;
  const s = new Session({ trainer: t, hr: null, settings: { drivetrain: 'mtb-1x12-sram-32', maxSendGrade: 0.16, minSendGrade: -0.10, gradeTrim: 0.12 } });
  assert.equal(s.gOff, 0.06, 'a large saved trim is not carried into the next ride');
  s.gradeOffset = 0.2; s.start(); s.gb.rear = s.gb.cogsEasyFirst.indexOf(14);
  const go = (sec) => { for (let x = 0; x < sec; x += 0.25) { t.step(); s.tick(0.25); } };
  go(60);
  assert.ok(s.maxed && s.gOff <= 0.06, `at the ceiling the trim doesn't climb (${s.gOff})`);
  s.gb.rear = 0; t.p = 200; t.c = 44;
  go(10);
  assert.ok(!s.maxed && s.lastSentGrade < 0.13, `32x52 at 20% sends ${s.lastSentGrade}`); // feedforward ~6.5% + at most the 6% carried trim
  // grinding: cadence reading drops to 0 for 2 s while pushing 200 W uphill -> stays engaged, keeps resistance
  t.c = 0; go(2);
  assert.ok(s.bike.engaged && s.lastSentGrade > 0.03, `still engaged, sends ${s.lastSentGrade}`);
  // really stopping (no power) still freewheels to minimum
  t.p = 0; go(3);
  assert.equal(s.lastSentGrade, -0.10);
  assert.ok(s.learned().gradeTrim <= 0.06);
});

test('slope trim stays steady when the trainer answers late', () => {
  // Nov 11: 20% at 55 rpm in 32x52 swung 180-270 W. A trainer whose force ramps over 3 s and whose power reading
  // arrives 4 s late made the old 4 s trim ring; the 20 s trim holds the power steady.
  const G = 9.80665;
  class Laggy extends SimTrainer {
    constructor() { super(); this.cad = 55; this.f = 0; this.hist = []; }
    step() {
      const v = (this.cad / 60) * 5.1, want = 75 * G * (this.grade + 0.004) + 4;
      this.f += ((want - this.f) * 0.25) / 3;
      this.hist.push(Math.max(0, this.f * v));
      const p = this.hist.length > 16 ? this.hist[this.hist.length - 17] : 0;
      this.data = { power: Math.round(p), cadence: this.cad, speedKmh: v * 3.6 };
    }
  }
  const t = new Laggy();
  const s = new Session({ trainer: t, hr: null, settings: { drivetrain: 'mtb-1x12-sram-32', riderKg: 77, bikeKg: 12, maxSendGrade: 0.16, minSendGrade: -0.10 } });
  s.gradeOffset = 0.2; s.start(); s.gb.rear = 0;
  const P = [];
  for (let x = 0; x < 240; x += 0.25) { t.step(); s.tick(0.25); if (x > 60 && x % 1 === 0) P.push(t.data.power); }
  const lo = Math.min(...P), hi = Math.max(...P);
  assert.ok(hi - lo < 20, `power swings ${lo}-${hi} W`);
  assert.ok(lo > 200 && hi < 260, `about the road's ~230 W (${lo}-${hi})`);
});

test('Session.tick: a trainer with no data yet counts as stopped', () => {
  const t = new SimTrainer(); t.data = undefined;
  const s = new Session({ trainer: t, hr: null, settings: {} });
  let ticks = 0; s.on('tick', () => ticks++);
  for (let i = 0; i < 20; i++) s.tick(0.25);
  assert.equal(ticks, 20, 'every tick still emits');
  assert.ok(!s.started && s.elapsed === 0, 'no auto start');
  s.start(); s.tick(0.25); s.tick(0.25); s.tick(0.25); s.tick(0.25);
  assert.equal(s.samples.length, 1);
  assert.deepEqual([s.samples[0].power, s.samples[0].cadence, s.samples[0].hr], [0, 0, undefined]);
});

test('Session.tick: a free step rides at 0% plus the rider offset, not its grade', () => {
  const t = new SimTrainer();
  const s = new Session({ trainer: t, hr: null, settings: {}, workout: { steps: [{ dur: 600, free: true }] } });
  s.segs[0].grade = 0.08; // a free step's own grade is never ridden
  s.start(); s.gradeOffset = 0.02;
  for (let i = 0; i < 40; i++) { t.step(); s.tick(0.25); }
  assert.ok(Math.abs(s.grade - 0.02) < 1e-9, `rides the offset (${s.grade})`);
});

test('slope trim at the trainer floor: a steep descent does not wind the trim down', () => {
  class Fixed extends SimTrainer { step() { this.data = { power: 200, cadence: 80, speedKmh: (80 / 60) * 5.1 * 3.6 }; } }
  const run = (minSendGrade) => {
    const t = new Fixed();
    const s = new Session({ trainer: t, hr: null, settings: { drivetrain: 'mtb-1x12-sram-32', minSendGrade, gradeTrim: 0.03 } });
    s.gradeOffset = -0.15; s.start(); s.gb.rear = 0;
    const at = [];
    for (let x = 0; x < 120; x += 0.25) { t.step(); s.tick(0.25); if (x === 40 || x === 119.75) at.push(s.gOff); }
    return { s, at };
  };
  const floor = run(-0.10);
  assert.ok(floor.s.bike.engaged, 'pedalling the easiest gear keeps the drivetrain engaged');
  assert.equal(floor.s.lastSentGrade, -0.10);
  assert.ok(floor.at[0] > -0.07 && floor.at[0] === floor.at[1], `once at the floor the trim stops moving (${floor.at})`);
  const open = run(-0.9);
  assert.equal(open.at[1], -0.12, 'with room below, the same error trims down to its limit');
});

test('Session.tick timing: grade 1 %/s, 3 s cadence window, new segment\'s target on the tick it starts', () => {
  const t = new SimTrainer();
  const f = new Session({ trainer: t, hr: null, settings: { autoPauseSec: 0 } });
  f.start(); f.gradeOffset = 0.05;
  for (let i = 0; i < 4; i++) { t.step(); f.tick(0.25); }
  assert.ok(Math.abs(f.grade - 0.01) < 1e-12, `1 % after 1 s (${f.grade})`);
  assert.equal(f.cadBuf.length, 4);
  for (let i = 0; i < 40; i++) { t.step(); f.tick(0.25); }
  assert.ok(Math.abs(f.grade - 0.05) < 1e-12, 'there after 5 s, then holds');
  assert.equal(f.cadBuf.length, 12, 'cadence window: 3 s of ticks');
  const e = new Session({ trainer: t, hr: null, settings: { ftp: 200, autoPauseSec: 0 }, workout: { steps: [{ dur: 1, power: 0.5 }, { dur: 60, power: 1 }] } });
  e.start();
  const seen = [];
  for (let i = 0; i < 5; i++) { t.step(); e.tick(0.25); seen.push([e.segI, e.target]); }
  assert.deepEqual(seen, [[0, 100], [0, 100], [0, 100], [1, 200], [1, 200]], 'the tick that ends a step already rides the next');
});

test('Session.tick boundaries: ERG cadence guard and auto resume after 1 s of pedalling', () => {
  class Fixed extends SimTrainer { step() { this.data = { power: this.p, cadence: this.c, speedKmh: 25 }; } }
  const t = new Fixed(); t.p = 150; t.c = 35;
  const s = new Session({ trainer: t, hr: null, settings: { ftp: 200, autoPauseSec: 0 }, workout: { steps: [{ dur: 600, power: 1 }] } });
  s.start();
  const go = (sec) => { for (let x = 0; x < sec; x += 0.25) { t.step(); s.tick(0.25); } };
  go(3); assert.equal(s.target, 200, 'up to 3 s under 40 rpm: full target');
  go(0.25); assert.equal(s.target, 120, 'past 3 s: eased to 60%');
  t.c = 50; go(5); assert.equal(s.target, 120, '40-60 rpm: still eased');
  t.c = 60; go(1); assert.equal(s.target, 120, 'exactly 60 rpm: still eased');
  t.c = 61; go(0.25); assert.equal(s.target, 200, 'over 60 rpm: back to full');
  // auto pause, then auto resume on the 4th tick of pedalling (exactly 1 s)
  const a = new Session({ trainer: t, hr: null, settings: { ftp: 200, autoPauseSec: 2 }, workout: { steps: [{ dur: 600, power: 1 }] } });
  a.start(); t.c = 80; t.p = 200;
  const ga = (sec) => { for (let x = 0; x < sec; x += 0.25) { t.step(); a.tick(0.25); } };
  ga(2); t.c = 0; t.p = 0; ga(2.5);
  assert.ok(a.paused && a.autoPaused, 'auto paused');
  t.c = 80; t.p = 200; ga(0.75); assert.ok(a.paused, '0.75 s: still paused');
  ga(0.25); assert.ok(!a.paused, '1 s of pedalling: resumed');
});

test('timed messages on slope steps: {watts} is the aim, or blank without one', () => {
  const wo = { steps: [
    { dur: 30, grade: 2, aim: 0.8, messages: [{ at: 1, text: 'Aim {watts} W' }] },
    { dur: 30, grade: 2, messages: [{ at: 1, text: 'Ride [{watts}]' }] },
  ] };
  const t = new SimTrainer();
  const s = new Session({ trainer: t, hr: null, settings: { ftp: 250 }, workout: wo });
  const said = []; s.on('message', (m) => said.push(m));
  s.start();
  for (let x = 0; x < 40; x += 0.25) { t.step(); s.tick(0.25); }
  assert.deepEqual(said, ['Aim 200 W', 'Ride []']);
  // ERG turned off by the rider: an ERG step's {watts} is still its planned watts at the effort
  const e = new Session({ trainer: t, hr: null, settings: { ftp: 250 }, workout: { steps: [{ dur: 60, power: 0.8, messages: [{ at: 2, text: 'Plan {watts} W' }] }] } });
  const heard = []; e.on('message', (m) => heard.push(m));
  e.start(); e.toggleErg(); e.intensity = 1.1;
  for (let x = 0; x < 4; x += 0.25) { t.step(); e.tick(0.25); }
  assert.equal(e.target, null);
  assert.deepEqual(heard, ['Plan 220 W']);
});

console.log(`\n${passed} tests passed`);

import { Gearbox, DRIVETRAINS, parseTeeth, checkSpec, presetFor, resolveDrivetrain } from '../js/engine/drivetrain.js';
import { TRAINERS, matchTrainer, trainerFor, trainerFits, cleanRange } from '../js/engine/trainers.js';
{
  const g = new Gearbox('road-2x12-shimano-50-34');
  assert.equal(g.label, '50x19'); // start near 2.6 in the big ring
  g.shiftRear(+1); assert.equal(g.label, '50x17');
  g.toggleFront(); assert.equal(g.label, '34x17');
  for (let i = 0; i < 20; i++) g.shiftRear(-1);
  assert.equal(g.label, '34x34');
  assert.ok(!g.shiftRear(-1));
  const m = new Gearbox('mtb-1x12-sram-34');
  assert.ok(!m.isDouble && !m.toggleFront());
  assert.equal(m.wheel, 2.32);
  const z = new Gearbox('zwift-24');
  assert.equal(z.label, '12'); assert.equal(z.ratio, 2.4);
  for (const [k, d] of Object.entries(DRIVETRAINS)) {
    if (d.seq) continue;
    assert.ok(d.cogs.length === 11 || d.cogs.length === 12, k);
    assert.deepEqual(d.cogs, [...d.cogs].sort((a, b) => a - b), `${k} cogs smallest first`);
    assert.equal(new Set(d.cogs).size, d.cogs.length, `${k} no repeated cog`);
    assert.deepEqual(d.rings, [...d.rings].sort((a, b) => a - b), `${k} rings small first`);
    assert.ok(d.group, `${k} has a group`);
    assert.equal(presetFor(d), k, `${k} is the only preset with its teeth`);
  }
  console.log('ok - drivetrains');
}
{
  // custom chainrings and cogs
  assert.deepEqual(parseTeeth('50/34'), [50, 34]);
  assert.deepEqual(parseTeeth(' 11-12, 13 14\u00d715 '), [11, 12, 13, 14, 15]);
  assert.equal(parseTeeth('50/3a'), null); assert.equal(parseTeeth(''), null);
  assert.match(checkSpec({ rings: [50, 34, 24], cogs: [11, 12, 13, 14, 15] }).error, /one or two/);
  assert.match(checkSpec({ rings: [34], cogs: [11, 34] }).error, /not just the range/);
  assert.match(checkSpec({ rings: [34], cogs: [10, 12, 12, 14, 16] }).error, /twice/);
  assert.match(checkSpec({ rings: [34, 34], cogs: [10, 12, 14, 16, 18] }).error, /different/);
  const ok = checkSpec({ rings: [50, 34], cogs: [34, 30, 27, 24, 21, 19, 17, 15, 14, 13, 12, 11], wheel: 2.105 }).spec;
  assert.deepEqual(ok.rings, [34, 50]); assert.equal(ok.cogs[0], 11);
  assert.equal(presetFor(ok), 'road-2x12-shimano-50-34');
  const mine = { rings: [36], cogs: [10, 12, 14, 16, 18, 21, 24, 28, 32, 36, 42, 52], wheel: 2.32 };
  assert.equal(presetFor(checkSpec(mine).spec), null);
  const spec = resolveDrivetrain({ drivetrain: 'custom', customDrivetrain: mine });
  const g = new Gearbox(spec);
  assert.equal(g.id, 'custom'); assert.ok(!g.isDouble); assert.equal(g.wheel, 2.32);
  for (let i = 0; i < 20; i++) g.shiftRear(-1);
  assert.equal(g.label, '36x52');
  // broken custom spec or unknown id falls back to the default drivetrain
  assert.equal(resolveDrivetrain({ drivetrain: 'custom', customDrivetrain: { rings: [], cogs: [] } }), 'road-2x12-shimano-50-34');
  assert.equal(resolveDrivetrain({ drivetrain: 'nope' }), 'road-2x12-shimano-50-34');
  const s = new Session({ trainer: new SimTrainer(), hr: null, settings: { drivetrain: 'custom', customDrivetrain: mine, wheelCirc: 2.2 } });
  assert.equal(s.gb.id, 'custom'); assert.equal(s.s.wheelCirc, 2.2); // the wheel is the bike's (Nov 12)
  console.log('ok - custom chainrings and cogs');
}
{
  // trainer grade range: picked from the Bluetooth name, and the session never sends outside it
  assert.equal(matchTrainer('KICKR CORE 5B1C'), 'wahoo-kickr-core');
  assert.equal(matchTrainer('KICKR 1234'), 'wahoo-kickr');
  assert.equal(matchTrainer('KICKR SNAP 99'), 'wahoo-kickr-snap');
  assert.equal(matchTrainer('Tacx Neo 2T 12345'), 'tacx-neo');
  assert.equal(matchTrainer('Some Trainer'), null);
  assert.equal(trainerFor(-0.10, 0.16), 'wahoo-kickr-core');
  assert.ok(trainerFits('zwift-hub', -0.10, 0.16) && !trainerFits('zwift-hub', -0.10, 0.2));
  assert.equal(trainerFor(-0.05, 0.25), 'tacx-neo');
  assert.equal(trainerFor(-0.15, 0.25), null);
  assert.deepEqual(cleanRange(0.05, 0.9), { min: 0, max: 0.4 });
  for (const t of Object.values(TRAINERS)) assert.ok(t.max > 0 && t.min <= 0);
  const trainer = new SimTrainer();
  const hr = new SimHr(trainer);
  const s = new Session({ trainer, hr, settings: { drivetrain: 'road-2x12-shimano-50-34', maxSendGrade: 0.16, minSendGrade: -0.10 } });
  s.gradeOffset = 0.2; s.start(); trainer.riderPower = 250;
  ride(s, trainer, hr, 60);
  assert.ok(trainer.grade <= 0.16 + 1e-9, `sent ${trainer.grade}`);
  trainer.riderPower = 0; s.gradeOffset = -0.1;
  ride(s, trainer, hr, 20);
  assert.equal(trainer.grade, -0.10);
  console.log('ok - trainer grade range');
}
{
  // sim session on a real drivetrain: front shift to the small ring on a climb drops resistance
  const trainer = new SimTrainer();
  const hr = new SimHr(trainer);
  const s = new Session({ trainer, hr, settings: { drivetrain: 'road-2x12-shimano-50-34' } });
  s.gradeOffset = 0.08; s.start(); trainer.riderPower = 220;
  ride(s, trainer, hr, 120);
  const cadBig = trainer.data.cadence;
  s.toggleFront();
  ride(s, trainer, hr, 30);
  assert.ok(trainer.data.cadence > cadBig * 1.3, `small ring spins faster (${cadBig.toFixed(0)} -> ${trainer.data.cadence.toFixed(0)})`);
  console.log(`ok - front shift on a climb (${cadBig.toFixed(0)} -> ${trainer.data.cadence.toFixed(0)} rpm)`);
  // coasting sends minimum resistance
  trainer.riderPower = 0;
  ride(s, trainer, hr, 10);
  assert.equal(trainer.grade, -0.15);
  console.log('ok - freewheel drops trainer to minimum resistance');
}

{
  // The reported bug: lightest gear on the flat must be light, not ~220 W at 90 rpm.
  const trainer = new SimTrainer({ realDev: 5.1, trainerMass: 75, c1: 2.9, c3: 0.51 });
  const hr = new SimHr(trainer);
  const s = new Session({ trainer, hr, settings: { drivetrain: 'road-2x12-shimano-50-34' } });
  s.start();
  s.toggleFront(); for (let i = 0; i < 12; i++) s.shift(-1); // 34x34
  trainer.riderPower = 60;
  ride(s, trainer, hr, 300);
  console.log(`   34x34 on 0%: ${trainer.data.cadence.toFixed(0)} rpm at ${trainer.data.power} W (sent grade ${(trainer.grade * 100).toFixed(1)}%)`);
  assert.ok(trainer.data.cadence > 100, 'lightest gear spins easily on the flat');
  // and a normal gear at a normal power gives realistic speed
  s.toggleFront(); for (let i = 0; i < 6; i++) s.shift(+1);
  trainer.riderPower = 200;
  ride(s, trainer, hr, 300);
  const v = s.bike.v * 3.6, expected = powerAt(s.bike.v, 0, s.s);
  console.log(`   ${s.gb.label} at 200 W: ${v.toFixed(1)} km/h, ${trainer.data.cadence.toFixed(0)} rpm, physics says ${expected.toFixed(0)} W, trim ${(s.gOff*100).toFixed(1)}%`);
  assert.ok(Math.abs(trainer.data.power - expected) / expected < 0.1, 'trainer power matches road physics on the flat');
  assert.ok(v > 30 && v < 37, `flat speed at 200 W ${v}`);
  console.log('ok - light gears are light (trainer drag compensated)');
}
{
  // distance-based slope steps advance by distance; per-segment stats accumulate
  const w = JSON.parse(fs.readFileSync(new URL('../workouts/sim-hill-repeats-1500.json', import.meta.url)));
  const trainer = new SimTrainer();
  const hr = new SimHr(trainer);
  const s = new Session({ trainer, hr, settings: { drivetrain: 'road-2x12-shimano-50-34' }, workout: w });
  s.start(); trainer.riderPower = 230;
  ride(s, trainer, hr, 610);
  assert.equal(s.segIndex, 1); assert.equal(s.seg.dist, 1500);
  const d0 = s.segD0;
  while (s.segIndex === 1) ride(s, trainer, hr, 1);
  assert.ok(Math.abs(s.bike.dist - d0 - 1500) < 15, `climb ended after ${(s.bike.dist - d0).toFixed(0)} m`);
  const a = s.segAgg[1];
  assert.ok(a.n > 100 && Math.abs(a.p / a.n - 230) < 25, `avg power on climb ${a.p / a.n}`);
  s.skip(); assert.equal(s.segIndex, 3);
  ride(s, trainer, hr, 20);
  s.finish();
  const ints = buildRide(s.samples, { name: w.name, ftp: 200, startMs: Date.now(), segs: s.segs }).intervals;
  assert.ok(ints.find((x) => x.i === 1 && x.dist === 1500 && x.avgP > 200));
  console.log(`ok - distance segments (climb 1 took ${a.n}s at ${Math.round(a.p / a.n)} W)`);
}
{
  // auto start on pedalling, auto pause in ERG with no watts, resume on pedalling
  const wo = JSON.parse(fs.readFileSync(new URL('../workouts/z2-60.json', import.meta.url)));
  const trainer = new SimTrainer(); const hr = new SimHr(trainer);
  const s = new Session({ trainer, hr, settings: {}, workout: wo });
  trainer.riderPower = 0; ride(s, trainer, hr, 5);
  assert.ok(!s.started, 'waits for pedalling');
  trainer.riderPower = 150; ride(s, trainer, hr, 3);
  assert.ok(s.started && !s.paused, 'started by pedalling');
  ride(s, trainer, hr, 30);
  trainer.riderPower = 0; ride(s, trainer, hr, 4);
  assert.ok(!s.paused); ride(s, trainer, hr, 2);
  assert.ok(s.paused && s.autoPaused, 'auto-paused after 5 s without watts');
  const t = s.elapsed; ride(s, trainer, hr, 20); assert.equal(s.elapsed, t, 'clock stops while paused');
  trainer.riderPower = 150; ride(s, trainer, hr, 2);
  assert.ok(!s.paused, 'resumes when pedalling');
  // manual pause is not auto-resumed
  s.togglePause(); ride(s, trainer, hr, 5); assert.ok(s.paused, 'manual pause holds');
  // slope: coasting downhill doesn't pause, stopping does
  const t2 = new SimTrainer(); const h2 = new SimHr(t2);
  const f = new Session({ trainer: t2, hr: h2, settings: {} });
  t2.riderPower = 200; ride(f, t2, h2, 60);
  f.gradeOffset = -0.06; t2.riderPower = 0; ride(f, t2, h2, 15);
  assert.ok(!f.paused && f.bike.v > 5, 'coasting downhill keeps riding');
  f.gradeOffset = 0.05; ride(f, t2, h2, 40);
  assert.ok(f.paused, 'stopped on a climb -> auto-paused');
  console.log('ok - auto start / pause / resume');
}
{
  const { parseCadence } = await import('../js/engine/workout.js');
  assert.deepEqual(parseCadence(90), { lo: 85, hi: 95, label: '90 rpm' });
  assert.deepEqual(parseCadence('80-90'), { lo: 80, hi: 90, label: '80-90 rpm' });
  assert.equal(parseCadence('100+').hi, Infinity);
  assert.equal(parseCadence(''), null);
  const wo = { steps: [{ dur: 120, power: 1.1, cadence: 100 }, { dur: 60, power: 0.5 }] };
  const trainer = new SimTrainer(); const hr = new SimHr(trainer);
  const s = new Session({ trainer, hr, settings: {}, workout: wo });
  s.start(); trainer.ergCadence = 90; ride(s, trainer, hr, 5);
  assert.equal(s.cadStatus, null, 'settling period');
  ride(s, trainer, hr, 10); assert.equal(s.cadStatus, 'low');
  trainer.ergCadence = 99; ride(s, trainer, hr, 4); assert.equal(s.cadStatus, 'ok');
  trainer.ergCadence = 108; ride(s, trainer, hr, 4); assert.equal(s.cadStatus, 'high');
  ride(s, trainer, hr, 110); assert.equal(s.cadStatus, null, 'no target on recovery');
  s.finish();
  const ints = buildRide(s.samples, { name: 'x', ftp: 200, startMs: Date.now(), segs: s.segs }).intervals;
  assert.ok(ints[0].cadTarget === '100 rpm' && ints[0].cadInRange > 0 && ints[0].cadInRange < 60, JSON.stringify(ints[0]));
  console.log(`ok - cadence targets (${ints[0].cadInRange}% in range)`);
}
{
  const { parseAim, ftpWatts, fillMessage } = await import('../js/engine/workout.js');
  const r2 = (a) => a && [a.lo, a.hi, a.mid].map((x) => Math.round(x * 1000) / 1000);
  assert.deepEqual(r2(parseAim(0.9)), [0.85, 0.95, 0.9]);
  assert.deepEqual(r2(parseAim(90)), [0.85, 0.95, 0.9], 'percent works too');
  assert.deepEqual(r2(parseAim([0.8, 0.9])), [0.8, 0.9, 0.85]);
  assert.deepEqual(r2(parseAim('85-95')), [0.85, 0.95, 0.9]);
  assert.deepEqual(r2(parseAim(null, 'Big gear, seated, ~90% FTP')), [0.85, 0.95, 0.9], 'from the text');
  assert.deepEqual(r2(parseAim(undefined, 'Hold 85-95% FTP')), [0.85, 0.95, 0.9]);
  assert.deepEqual(r2(parseAim(1.05, 'about 90% FTP')), [1, 1.1, 1.05], 'aim wins over the text');
  assert.equal(parseAim(null, 'Easy spin'), null);
  assert.equal(parseAim('', ''), null);
  assert.equal(parseAim([0.9, 0.8]), null, 'upside-down range');
  assert.equal(ftpWatts('Big gear, seated, ~90% FTP', 240), 'Big gear, seated, ~216 W');
  assert.equal(ftpWatts('Hold 85-95% FTP, then 105% of FTP', 240), 'Hold 204-228 W, then 252 W');
  assert.equal(ftpWatts('Your new FTP is 75% of your best minute.', 240), 'Your new FTP is 75% of your best minute.');
  assert.equal(ftpWatts('', 240), '');
  // flatten: slope steps only (ERG and free ride never get an aim)
  const segs = flatten({ steps: [{ dur: 60, power: 0.9, text: '~90% FTP' }, { dur: 60, grade: 6, text: '~90% FTP' }, { dur: 60, free: true }] });
  assert.deepEqual(segs.map((g) => !!g.aim), [false, true, false]);
  // messages: watts on slope steps, {watts} = the aim
  const sim = { kind: 'sim', rep: null }, erg = { kind: 'erg', rep: null };
  assert.equal(fillMessage('Aim for about 90% FTP.', { seg: sim, ftp: 240 }), 'Aim for about 216 W.');
  assert.equal(fillMessage('Settle at {watts} W.', { seg: sim, watts: 216, ftp: 240 }), 'Settle at 216 W.');
  assert.equal(fillMessage('6 x 4 min at 110% FTP.', { seg: erg, ftp: 240 }), '6 x 4 min at 110% FTP.', 'ERG text stays as written');
  // the session: settle 10 s, then the 5 s power average against the band (FTP 200, aim 0.9 = 170-190 W)
  const wo = { steps: [{ dur: 120, grade: 4, aim: 0.9, messages: [{ at: 1, text: 'Hold {watts} W, ~90% FTP' }] }, { dur: 60, grade: 0 }] };
  const trainer = new SimTrainer(); const hr = new SimHr(trainer);
  const s = new Session({ trainer, hr, settings: { ftp: 200 }, workout: wo });
  const said = []; s.on('message', (m) => said.push(m));
  const at = (w, sec) => { const td = trainer.data; for (let i = 0; i < sec * 4; i++) { trainer.data = { ...td, power: w, cadence: 80, speedKmh: 20 }; s.tick(0.25); } };
  assert.equal(s.aimStatus, null, 'not started');
  s.start(); at(140, 5);
  assert.equal(s.aimStatus, null, 'settling');
  at(140, 6); assert.equal(s.aimStatus, 'low');
  at(180, 6); assert.equal(s.aimStatus, 'ok');
  at(230, 6); assert.equal(s.aimStatus, 'high');
  s.togglePause(); assert.equal(s.aimStatus, null, 'paused'); s.togglePause();
  at(180, 100); assert.equal(s.aimStatus, null, 'no aim on the flat');
  assert.deepEqual(said, ['Hold 180 W, ~180 W']);
  console.log('ok - slope power aim: parse, watts in slope text and messages, low / ok / high after settling');
}
{
  const w = { steps: [{ dur: 900, watts: 100, cadence: 85 }] };
  const trainer = new SimTrainer(); const hr = new SimHr(trainer);
  const s = new Session({ trainer, hr, settings: { ftp: 263 }, workout: w });
  s.start(); trainer.ergCadence = 85; ride(s, trainer, hr, 20);
  assert.equal(trainer.erg, 100, 'absolute watts ignore FTP');
  assert.equal(s.cadStatus, 'ok');
  console.log('ok - absolute-watts test session (100 W @ 85 rpm)');
}
{
  const erg = new Session({ trainer: new SimTrainer(), hr: null, settings: {}, workout: { steps: [{ dur: 60, power: 0.5 }] } });
  assert.equal(erg.mode, 'erg', 'ERG layout before the ride starts');
  const slope = new Session({ trainer: new SimTrainer(), hr: null, settings: {}, workout: { steps: [{ dur: 60, grade: 3 }] } });
  assert.equal(slope.mode, 'sim');
  console.log('ok - mode known before start');
}

test('Load: start-of-day fitness, fatigue and form that add up; today counts from midnight', () => {
  const rides = [{ id: '2026-11-10T1918', tss: 30 }, { id: '2026-11-11T1920', tss: 100 }];
  const s = loadSeries(rides, new Date(2026, 10, 12, 0, 5)); // 12:05 am
  assert.equal(s.at(-1).date, '2026-11-12');
  assert.deepEqual(s.map((d) => d.date), ['2026-11-10', '2026-11-11', '2026-11-12']);
  assert.equal(s[0].ctl, 0); assert.equal(s[0].atl, 0); // a ride day starts before its ride
  assert.ok(s[2].tsb < s[1].tsb); // the day after a hard ride, form is lower
  for (const d of s) assert.ok(Math.abs(d.tsb - (d.ctl - d.atl)) <= 0.11);
  const n = loadNow(s.at(-1));
  assert.equal(n.form, n.fitness - n.fatigue);
  assert.equal(loadSeries([], new Date(2026, 10, 12, 9)).length, 1);
  assert.equal(formLabel(5), 'Balanced'); assert.equal(formLabel(6), 'Fresh'); assert.equal(formLabel(40), 'Very fresh');
});

test('Main set phrase: sets, over-unders, Zone 2 rides with pickups', () => {
  const wo = (id) => JSON.parse(fs.readFileSync(new URL(`../workouts/${id}.json`, import.meta.url)));
  const ftp = 217;
  const ms = (w) => mainSet(w, ftp).replace(/\u00a0/g, ' ');
  assert.ok(!/ /.test(mainSet(wo('vo2-30-15'), ftp)), 'phrases keep together');
  assert.equal(ms(wo('vo2-30-15')), '3 x 10 x 30 s at 271 W');
  assert.equal(ms(wo('mtb-overunders-3x9')), '3 x 9 min at 206/250 W');
  assert.equal(ms(wo('z2-90')), '60 min at 152 W, 3 x 5 min at 178 W');
  assert.equal(ms(wo('z2-120')), '90 min at 152 W, 2 x 5 min at 174 W');
  assert.equal(ms(wo('easy-45-spinups')), '27 min at 141 W, 3 x 1 min at 184 W');
  assert.equal(ms(wo('vo2-5x4-110')), '5 x 4 min at 239 W');
  assert.equal(ms(wo('sweetspot-3x12')), '3 x 12 min at 195 W');
  assert.equal(ms(wo('z2-tempo-60')), '20 min at 174 W');
  assert.equal(ms(wo('z2-60')), '45 min at 148 W');
  assert.equal(ms(wo('ramp-test')), '');
  assert.equal(ms(wo('sim-climb-repeats')), '');
  assert.equal(ms({ steps: [{ dur: 600, power: 0.5 }, { dur: 60, power: 1.2 }, { dur: 600, power: 0.5 }] }), ''); // lone short effort
});

test('Ramp test is open-ended and ends when the rider fails', () => {
  const wo = JSON.parse(fs.readFileSync(new URL('../workouts/ramp-test.json', import.meta.url)));
  const steps = (s) => s.segs.filter((g) => g.untilFail);
  // strong rider: holds 400 W, past the 12 planned steps (100 to 320 W)
  const tr = new SimTrainer(), hr = new SimHr(tr);
  tr.ergMax = 400;
  const s = new Session({ trainer: tr, hr, settings: { ftp: 200 }, workout: wo });
  const ends = []; s.on('testEnd', (e) => ends.push(e));
  s.start();
  ride(s, tr, hr, 7 * 60 + 17 * 60 + 30);
  assert.equal(ends.length, 1, 'test ended once');
  assert.equal(ends[0].reason, 'fail');
  assert.equal(ends[0].label, 'Step 17', JSON.stringify(ends[0])); // 100 + 16 x 20 = 420 W > 400 W
  assert.equal(ends[0].target, 420);
  assert.equal(steps(s).length, 17, 'steps not ridden are gone');
  assert.equal(s.seg.label, 'Cool-down', 'cool-down follows the failed step');
  const cut = steps(s).at(-1);
  assert.ok(cut.dur >= 8 && cut.dur <= 12, `failed step cut where it failed (${cut.dur} s)`);
  assert.equal(steps(s)[15].watts, 400); assert.equal(steps(s)[15].from, 2);
  assert.equal(steps(s)[13].label, 'Step 14');
  for (let i = 1; i < s.segs.length; i++) assert.equal(s.segs[i].start, s.segs[i - 1].end, 'chart times stay continuous');
  ride(s, tr, hr, 300);
  const doc = buildRide(s.samples, { ftp: 200, startMs: Date.now(), segs: s.segs, segsChanged: s.segsChanged, tags: ['test'] });
  assert.equal(doc.segs.length, s.segs.length, 'ride doc carries the steps as ridden');
  assert.ok(doc.summary.bests[60] >= 390, `best minute ${doc.summary.bests[60]} W`);
  assert.ok(Math.abs(doc.intervals.find((x) => x.label === 'Step 16')?.avgP - 400) <= 3, 'step 16 held at 400 W');

  // weaker rider fails inside the plan; holding B in the test ends the test, not the ride
  const tr2 = new SimTrainer(), hr2 = new SimHr(tr2);
  const s2 = new Session({ trainer: tr2, hr: hr2, settings: { ftp: 200 }, workout: wo });
  s2.start();
  ride(s2, tr2, hr2, 7 * 60 + 10 * 60 + 30);
  assert.equal(s2.seg.label, 'Step 11');
  assert.equal(s2.endTest('manual'), true);
  assert.equal(s2.seg.label, 'Cool-down');
  assert.equal(steps(s2).length, 11);
  assert.equal(s2.endTest('manual'), false, 'outside the test there is nothing to end');
  assert.equal(s2.finished, false);

  // stopping mid-test ends it right away, never an auto-pause first
  const tr3 = new SimTrainer(), hr3 = new SimHr(tr3);
  const s3 = new Session({ trainer: tr3, hr: hr3, settings: { ftp: 200 }, workout: wo });
  const ends3 = []; s3.on('testEnd', (e) => ends3.push(e)); let paused3 = 0; s3.on('autopause', () => paused3++);
  s3.start(); ride(s3, tr3, hr3, 7 * 60 + 70);
  tr3.riderPower = 0; ride(s3, tr3, hr3, 8); // a break at 120 W: auto-pause, test goes on
  assert.equal(paused3, 1); assert.equal(s3.seg.label, 'Step 2'); assert.equal(ends3.length, 0);
  tr3.riderPower = 180; ride(s3, tr3, hr3, 3 * 60);
  tr3.riderPower = 0; ride(s3, tr3, hr3, 3);
  assert.equal(ends3[0]?.reason, 'stopped', 'stopping ends the test within 3 s');
  assert.equal(s3.seg.label, 'Cool-down');
  ride(s3, tr3, hr3, 25);
  assert.equal(paused3, 1, 'no auto-pause while the result is up');
  ride(s3, tr3, hr3, 10);
  assert.equal(paused3, 2, 'auto-pause works again after 30 s');

  // the builder keeps the flag
  assert.ok(cleanWorkout(wo).steps.filter((x) => x.untilFail).length === 12);
  assert.deepEqual(cleanWorkout({ steps: [{ dur: 60, grade: 6, aim: 0.9 }, { dur: 60, grade: 6, aim: [0.8, 0.9] }, { dur: 60, grade: 6, aim: '85-95' }] }).steps.map((x) => x.aim), [0.9, [0.8, 0.9], '85-95'], 'Mine keeps the power aim');
});

test('Ramp test coach and {name}', async () => {
  const { stepCue, resultCue, bestAvg } = await import('../js/testcoach.js');
  const st = {};
  assert.match(stepCue({ n: 1, watts: 100, ftp: 200, name: 'Agustín', st }).takeover.line, /Here we go, Agustín/);
  assert.equal(stepCue({ n: 3, watts: 140, ftp: 200, st }).takeover, null, 'easy steps: no takeover');
  assert.match(stepCue({ n: 6, watts: 200, ftp: 200, st }).takeover.line, /Past your FTP/);
  const later = stepCue({ n: 7, watts: 220, ftp: 200, st });
  assert.ok(later.takeover && !/Past your FTP/.test(later.takeover.line) && later.finish, 'every hard step: takeover + 15 s cue');
  assert.match(stepCue({ n: 9, watts: 260, ftp: 200, prevBest: 250, st }).takeover.line, /Past your last test/);
  assert.equal(bestAvg([...Array(30).fill(100), ...Array(60).fill(300), ...Array(30).fill(100)]), 300);
  const r = resultCue({ best60: 320, ftp: 200, name: 'Agustín' });
  assert.equal(r.ftp, 240); assert.equal(r.takeover.big, 'FTP 240 W'); assert.match(r.takeover.line, /Huge effort, Agustín/); assert.match(r.takeover.sub, /\+40 W/);
  assert.match(resultCue({ best60: 240, ftp: 200 }).takeover.line, /^Solid effort\.$/);
  const { fillMessage } = await import('../js/engine/workout.js');
  assert.deepEqual(['Nice, {name}.', '{name}, go!', 'Go {name}!', 'early'].map((t) => fillMessage(t, {})), ['Nice.', 'Go!', 'Go!', 'early']);
  assert.equal(fillMessage('Nice, {name}.', { name: 'Agustín' }), 'Nice, Agustín.');
});

test('no ?v= build stamps in the code: only the deploy adds them (tools/stamp.mjs), so editors and tsc read the imports', () => {
  const files = ['index.html', 'whoop.html', ...fs.readdirSync('js', { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => `js/${f}`)];
  const stamped = files.filter((f) => /\.(?:js|css)\?v=/.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(stamped, [], 'run git checkout on these, or take ?v=... off by hand: never commit a stamped copy');
});
