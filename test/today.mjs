// Today and Calendar (js/today.js): the pure pieces (day facts, card and hero markup, the daily coach's call).
// renderOverview / renderHero / renderWeek / renderCalendar are DOM code, checked by the smoke test (seeded week,
// fixed clock). Uses the real coach library in workouts/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  dayInfo, workoutColor, dayCardHtml, rideStatsHtml, complianceLine, heroDoneBody, heroNums, heroCoach, coachCardHtml,
  coachDecision, DECISION_LABEL, planDone, fmtHours, BIKE_ICO, overviewHtml, calGridHtml, calDayHtml, planEmpty, heroOffBody,
  heroRideBody, heroMoreHtml,
} from '../js/today.js';
import { woMeta } from '../js/profile.js';
import { flatten, totalDuration, estimateTSS, mainSet, isTrack } from '../js/engine/workout.js';
import { fmtTime } from '../js/ridepage.js';
import { loadSeries, loadNow, formLabel } from '../js/stats.js';
import { LOAD_INFO } from '../js/training.js';
import { DEFAULT_SETTINGS } from '../js/engine/session.js';

let n = 0;
const ok = (name) => { n++; console.log('ok -', name); };
const root = path.resolve(new URL('..', import.meta.url).pathname);
const LIB = JSON.parse(fs.readFileSync(path.join(root, 'workouts/index.json'), 'utf8')).workouts
  .map((f) => JSON.parse(fs.readFileSync(path.join(root, 'workouts', f), 'utf8')));
const W = (id) => LIB.find((w) => w.id === id);
const ftp = DEFAULT_SETTINGS.ftp;
const ride = (id, x = {}) => ({ summary: { id, name: `Ride ${id}`, durSec: 3600, tss: 50, ftp: 240, ...x } });
const v = {
  plan: {
    days: { '2026-11-16': 'z2-60', '2026-11-17': 'vo2-30-15', '2026-11-18': 'sweetspot-3x12', '2026-11-19': 'rest', '2026-11-20': 'strength', '2026-11-21': 'sim-rolling-45', '2026-11-22': 'z2-90', '2026-11-23': 'gone-workout' },
    notes: { '2026-11-18': 'Steady <not> heroic.' },
    optional: ['2026-11-22', '2026-11-15'],
    daily: { '2026-11-19': { action: 'rest', reason: 'Legs & lungs need a day.' }, '2026-11-24': { action: 'mystery', reason: 'Odd one.' }, '2026-11-25': { action: 'kept' } },
  },
  library: LIB,
  rows: [
    ride('2026-11-18T0715', { name: 'Free <ride>', tss: 15 }),
    ride('2026-11-17T2100', { name: 'Evening spin', tss: 8 }), // newest first: the spin after the workout comes first
    ride('2026-11-17T1830', { name: 'VO2', workoutId: 'vo2-30-15', tss: 72 }),
    { ...ride('2026-11-16T1000', { workoutId: 'z2-60' }), demo: true },
  ],
  settings: { ...DEFAULT_SETTINGS, ftp: 250, riderKg: 80 },
  today: '2026-11-18',
  gradeHex: (g) => `grade(${g})`, zoneHex: (f) => `zone(${+f.toFixed(3)})`,
  prof: { ftp, zoneHex: (f) => `zone(${+f.toFixed(3)})`, gradeHex: (g) => `grade(${g})` }, // the profile charts' look (js/profile.js)
};
const count = (s, re) => (s.match(re) || []).length;

// ---- day facts
const wed = dayInfo('2026-11-18', v);
assert.equal(wed.workout.id, 'sweetspot-3x12');
assert.equal(wed.kind, 'ride');
assert.equal(wed.note, 'Steady <not> heroic.');
assert.equal(wed.done.name, 'Free <ride>', 'another ride counts as done (the hero still leaves the workout open)');
assert.deepEqual([wed.isToday, wed.isPast, wed.optional], [true, false, false]);
const tue = dayInfo('2026-11-17', v);
assert.equal(tue.ridden.length, 2);
assert.equal(tue.done.name, 'VO2', 'the planned workout wins over another ride the same day');
assert.deepEqual([tue.isToday, tue.isPast], [false, true]);
assert.equal(dayInfo('2026-11-16', v).ridden.length, 0, 'demo rides never count');
assert.equal(dayInfo('2026-11-16', v).done, undefined);
assert.deepEqual([dayInfo('2026-11-19', v).kind, dayInfo('2026-11-19', v).workout], ['rest', null]);
assert.equal(dayInfo('2026-11-20', v).kind, 'strength');
assert.equal(dayInfo('2026-11-22', v).optional, true);
assert.deepEqual([dayInfo('2026-11-23', v).workout, dayInfo('2026-11-23', v).kind], [null, 'gone-workout'], 'a workout the library lost is not a ride');
assert.deepEqual([dayInfo('2026-12-30', v).kind, dayInfo('2026-12-30', v).note], [null, '']);
assert.equal(dayInfo('2026-11-18', { ...v, plan: null, rows: undefined }).workout, null, 'no plan, no rides');
ok('day facts: workout, done (planned workout first), demo rides left out, rest / strength, optional, past / today');

// ---- the day's color: steepest grade on a slope day, else the zone of the hardest stretch (30 s or more)
const sim = W('sim-rolling-45');
assert.equal(workoutColor(sim, v), `grade(${Math.max(...flatten(sim).map((x) => x.grade ?? 0))})`);
const ss = W('sweetspot-3x12'), ssWork = Math.max(...flatten(ss).filter((x) => x.kind === 'erg' && x.dur >= 30).map((x) => (x.from + x.to) / 2));
assert.equal(workoutColor(ss, v), `zone(${+ssWork.toFixed(3)})`);
const spike = { id: 'spike', steps: [{ dur: 600, power: 0.6 }, { dur: 10, power: 2 }, { dur: 600, power: 0.6 }] };
assert.equal(workoutColor(spike, v), 'zone(0.6)', 'a 10 s spike does not color the day');
ok('day color: steepest grade for slope days, hardest 30 s+ stretch for ERG');

// ---- Next days cards
const card = (key) => dayCardHtml(dayInfo(key, v), v);
const wedCard = card('2026-11-18');
assert.match(wedCard, /data-day="2026-11-18"/);
assert.match(wedCard, />Wed 18</, 'weekday and date (local noon, same in every time zone)');
assert.ok(wedCard.includes(`<div class="d-name">Sweet spot 3 x 12</div><div class="d-meta">${woMeta(W('sweetspot-3x12'))}</div>`));
assert.match(wedCard, new RegExp(`--c:zone\\(${+ssWork.toFixed(3)}\\)`));
assert.match(wedCard, /&#10003; Free &lt;ride&gt; &middot; 15 TSS/, 'another ride: its (escaped) name');
assert.match(wedCard, /class="day\s+done"/);
assert.match(card('2026-11-17'), /&#10003; Done &middot; 72 TSS/, 'the planned workout: Done');
assert.match(card('2026-11-17'), /class="day  past done"/);
assert.match(card('2026-11-16'), /<div class="d-missed">Missed<\/div>/);
assert.match(dayCardHtml(dayInfo('2026-11-15', { ...v, plan: { ...v.plan, days: { '2026-11-15': 'z2-60' } } }), v), /Skipped \(optional\)/);
assert.match(card('2026-11-22'), /<div class="d-missed">Optional<\/div>/);
assert.match(card('2026-11-19'), /<div class="d-name muted">Rest<\/div>/);
assert.match(card('2026-11-19'), /class="day nowo  "/);
assert.match(card('2026-11-19'), /--c:transparent/);
assert.match(card('2026-11-20'), />Strength</);
assert.match(card('2026-12-30'), />Nothing planned</);
ok('Next days cards: name and meta, color, done / missed / skipped / optional, rest, strength, nothing planned');

// ---- a finished ride's numbers (done hero, Calendar day)
const vo2 = W('vo2-30-15');
const r = { id: '2026-11-17T1830', workoutId: 'vo2-30-15', name: 'VO2', durSec: 3300, np: 210, avgP: 180, tss: 72, if: 0.84, kj: 600, avgHr: 150, maxHr: 178, compliance: { avg: 97, min: 93, reps: 30 } };
const stats = rideStatsHtml(vo2, r, v);
const labels = (h) => [...h.matchAll(/<b>(.*?)<\/b>/g)].map((m) => m[1]);
assert.deepEqual(labels(stats), ['Time', 'NP', 'TSS', 'IF', 'Avg HR', 'Intervals']);
assert.match(stats, new RegExp(`>${fmtTime(3300)}</div><div class="l"><b>Time</b><span class="wide-only"> &middot; plan ${fmtTime(totalDuration(vo2))}`));
assert.match(stats, /210 W<\/div><div class="l"><b>NP<\/b><span class="wide-only"> &middot; avg 180 W/);
assert.match(stats, new RegExp(`<b>TSS</b><span class="wide-only"> &middot; plan ~${estimateTSS(vo2)}`));
assert.match(stats, /0\.84<\/div><div class="l"><b>IF<\/b><span class="wide-only"> &middot; 600 kJ/);
assert.match(stats, /class="v hr">150<\/div><div class="l"><b>Avg HR<\/b><span class="wide-only"> &middot; max 178/);
assert.match(stats, /class="v warn">97%<\/div><div class="l"><b>Intervals<\/b><span class="wide-only"> &middot; 30 reps &middot; min 93%/);
assert.match(rideStatsHtml(vo2, { ...r, compliance: { avg: 100, min: 95, reps: 1 } }, v), /class="v ok">100%.*1 rep &middot;/);
const free = rideStatsHtml(vo2, { id: 'x', name: 'Free', durSec: 600, tss: 0 }, v);
assert.deepEqual(labels(free), ['Time', 'TSS'], 'only the numbers the ride has (TSS 0 still shows)');
assert.doesNotMatch(free, /plan/, 'another ride: no plan numbers');
assert.doesNotMatch(rideStatsHtml(sim, { workoutId: sim.id, durSec: 600, tss: 30 }, v), /plan ~/, 'slope workouts have no planned TSS');
assert.deepEqual(labels(rideStatsHtml(null, { durSec: 60, tss: 1 }, v)), ['Time', 'TSS'], 'no planned workout');
ok('ride numbers: only what the ride has, plan figures for the planned workout, intervals ok / warn at 95%');

assert.equal(complianceLine(null), '');
assert.equal(complianceLine({ min: 95, reps: 1 }), 'All 1 rep on target.');
assert.equal(complianceLine({ min: 99, reps: 4 }), 'All 4 reps on target.');
assert.equal(complianceLine({ min: 93, reps: 30 }), 'Weakest rep at 93% of target.');
ok('compliance line: all on target from 95%, else the weakest rep');

// ---- the done hero and the phone's big numbers
const doneSame = heroDoneBody(vo2, { ...r, start: '2026-11-17T18:30:00' }, 'Tue, Nov 17', v);
assert.match(doneSame, /<span class="ok">Done\.<\/span> VO2max 30\/15 x 3 sets/);
assert.match(doneSame, /<p class="hero-desc">Weakest rep at 93% of target\.<\/p>/);
assert.match(doneSame, /<span>Tue, Nov 17 &middot; \d{1,2}:30/, 'the time it was ridden');
assert.equal(count(doneSame, /<div class="hero-prof prof-hover"><svg class="profile" viewBox="0 0 1000 100" /g), 1, 'the planned workout\'s profile');
assert.equal(count(doneSame, /<(polygon|rect) data-i=/g), flatten(W('vo2-30-15'), ftp).length, 'a shape per step');
assert.equal(count(doneSame, /class="hs"/g), 6);
assert.match(doneSame, /id="hero-see"/);
assert.match(doneSame, /id="btn-free"/);
const doneOther = heroDoneBody(vo2, { id: 'x', workoutId: 'z2-60', name: 'Zone <2>', durSec: 3600, tss: 40 }, 'Tue, Nov 17', v);
assert.match(doneOther, /Done\.<\/span> Zone &lt;2&gt;/);
assert.match(doneOther, /Instead of VO2max 30\/15 x 3 sets\./);
assert.doesNotMatch(doneOther, /class="hero-prof/, 'no profile of a workout that was not ridden');
assert.doesNotMatch(heroDoneBody(vo2, { ...r, compliance: null }, 'd', v), /hero-desc/, 'nothing to say: no line');
ok('done hero: result, time ridden, numbers, profile only for the planned workout, "Instead of" for a swap');

const nums = (w) => [...heroNums(w, mainSet(w, ftp), v).matchAll(/<div class="v">(.*?)<\/div><div class="l">(.*?)<\/div>/g)].map((m) => [m[1].replace(/<\/?small>/g, ''), m[2]]);
const ssNums = nums(ss), ssSet = mainSet(ss, ftp);
assert.deepEqual(ssNums.map(([, l]) => l), [ssSet.replace(/\sat\s[\d/]+\sW/, '').trim(), 'Time', 'TSS']);
assert.equal(ssNums[0][0], `${ssSet.match(/\sat\s([\d/]+)\sW/)[1]}W`);
assert.deepEqual(ssNums[1], [`${Math.round(totalDuration(ss) / 60)}min`, 'Time']);
assert.deepEqual(ssNums[2], [`~${estimateTSS(ss)}`, 'TSS']);
assert.match(heroNums(ss, mainSet(ss, ftp), v), /class="hn main"/);
const climb = W('climb-el-durazno');
assert.ok(isTrack(flatten(climb)));
assert.equal(heroNums(climb, '', v), '', 'real climbs keep the meta line (ascent)');
assert.deepEqual(nums(W('ramp-test')).map(([, l]) => l), ['Time', 'TSS'], 'no main set: time and TSS');
for (const w of LIB.filter((x) => flatten(x).every((s) => s.kind === 'sim'))) assert.equal(heroNums(w, '', v), '', `${w.id}: slope workouts keep the meta line`);
const mixed = { id: 'mixed', steps: [{ dur: 300, power: 0.5 }, { dur: 600, grade: 5 }] };
assert.ok(!isTrack(flatten(mixed)));
assert.deepEqual(nums(mixed).map(([, l]) => l), ['Time'], 'part slope: no TSS estimate');
ok('hero numbers: main set watts, time, TSS; no TSS with slope parts; nothing for slope workouts');

// ---- the daily coach's call (WHOOP recovery left the app Nov 28)
assert.equal(coachDecision('2026-11-18', v), '');
assert.equal(coachDecision('2026-11-25', v), '', 'no reason, nothing to show');
assert.equal(coachDecision('2026-11-19', v), '<p class="coach-call"><span class="tag coach">coach &middot; Rest instead</span> Legs &amp; lungs need a day.</p>');
assert.match(coachDecision('2026-11-24', v), /coach &middot; Coach<\/span> Odd one\./, 'an unknown action is just "Coach"');
assert.deepEqual(Object.keys(DECISION_LABEL), ['kept', 'scaled', 'swapped', 'moved', 'rest']);
ok("coach's decision: label by action, nothing without a reason");

const hero = (key, x = {}) => heroCoach({ ...dayInfo(key, v), ...x }, v);
assert.equal(hero('2026-11-18'), '', 'no decision: nothing');
assert.equal(hero('2026-11-19'), '<div class="hero-coach"><span><span class="tag coach">coach &middot; Rest instead</span> Legs &amp; lungs need a day.</span></div>');
assert.match(hero('2026-11-19', { done: { name: 'x' } }), /Legs &amp; lungs/, 'stays once ridden');
assert.equal(coachCardHtml('2026-11-19', v), '<div class="coach-card"><div class="cc-l">Coach &middot; Rest instead</div><p class="cc-t">Legs &amp; lungs need a day.</p></div>');
assert.match(coachCardHtml('2026-11-24', v), /Coach &middot; Today<\/div>/, 'an unknown action');
assert.equal(coachCardHtml('2026-11-25', v), '', 'no reason: no card');
assert.equal(coachCardHtml('2026-11-18', { ...v, plan: null }), '', 'no plan');
ok('hero coach line and the phone coach card: text only, nothing without a decision');

// planned rides done as planned, last 4 weeks: Nov 16 z2-60 only as a demo ride (not done), Nov 17 VO2 ridden (done),
// Nov 18 today with only a free ride (still open, left out), optional Nov 15 left out
assert.deepEqual(planDone(new Date(2026, 10, 18, 9), v), { done: 1, planned: 2 });
assert.deepEqual(planDone(new Date(2026, 10, 18, 9), { ...v, rows: [...v.rows, ride('2026-11-18T1800', { workoutId: 'sweetspot-3x12' })] }), { done: 2, planned: 3 }, 'today counts once ridden');
assert.deepEqual(planDone(new Date(2026, 10, 18, 9), v, 2), { done: 1, planned: 1 }, 'window');
assert.deepEqual(planDone(new Date(2026, 10, 18, 9), { ...v, plan: null }), { done: 0, planned: 0 });
ok('plan done: as planned only, optional days and an open today left out');

// ---- overview tiles (three tiles; the phone adds the coach card, which css pulls to the top)
const now = new Date(2026, 10, 18, 9, 0);
const ov = overviewHtml(now, false, v), ovPhone = overviewHtml(now, true, v);
const tiles = (h) => [...h.matchAll(/<div class="ol">(.*?)<\/div><div class="v">(.*?)<\/div>/g)].map((m) => [m[1], m[2].replace(/<[^>]+>/g, '').replace(/&middot;/g, '·').replace(/\s+/g, ' ').trim()]);
const tileOf = (h, l) => tiles(h).find(([x]) => x === l)?.[1];
assert.deepEqual(tiles(ov).map(([l]) => l), ['This week', 'Form', 'FTP']);
assert.deepEqual(tiles(ovPhone).map(([l]) => l), ['This week', 'Form', 'FTP']);
assert.doesNotMatch(ov + ovPhone, /Recovery|WHOOP|rec-/, 'no recovery anywhere');
assert.doesNotMatch(ovPhone, /coach-card/, 'no decision today: no card');
const vDec = { ...v, plan: { ...v.plan, daily: { '2026-11-18': { action: 'scaled', reason: 'Ride it at 97%.' } } } };
assert.match(overviewHtml(now, true, vDec), /<div class="coach-card"><div class="cc-l">Coach &middot; Adjusted<\/div><p class="cc-t">Ride it at 97%\.<\/p><\/div>$/, 'phone: the card, last');
assert.doesNotMatch(overviewHtml(now, false, vDec), /coach-card/, 'desktop: the call stays in the hero line');
const real = v.rows.filter((r) => !r.demo).map((r) => r.summary);
const wk = ['16', '17', '18', '19', '20', '21', '22'].map((d) => `2026-11-${d}`);
const planSec = wk.filter((k) => W(v.plan.days[k]) && !v.plan.optional.includes(k)).reduce((a, k) => a + totalDuration(W(v.plan.days[k])), 0);
const doneSec = real.filter((r) => wk.includes(r.id.slice(0, 10))).reduce((a, r) => a + r.durSec, 0);
assert.equal(tileOf(ov, 'This week'), `${fmtHours(doneSec)} / ${fmtHours(planSec)}`, 'done / planned, optional day left out, demo ride left out');
assert.deepEqual([...ov.matchAll(/<span class="wd (.*?)"/g)].map((m) => m[1]), ['plan', 'done', 'done today', 'off', 'off', 'plan', 'plan']);
assert.equal([...ov.matchAll(/<em>(.)<\/em>/g)].map((m) => m[1]).join(''), 'MTWTFSS');
const ld = loadNow(loadSeries(real, now, 90).at(-1));
assert.equal(tileOf(ov, 'Form'), `${ld.form > 0 ? '+' : ''}${ld.form} ${formLabel(ld.form).toLowerCase()}`);
assert.ok(ov.includes(`<div class="os">fitness ${ld.fitness} &middot; fatigue ${ld.fatigue}</div>`));
assert.equal(tileOf(ovPhone, 'Form'), `${ld.form > 0 ? '+' : ''}${ld.form}`, 'phone: the label goes under the number');
assert.ok(ovPhone.includes(`<div class="os">${formLabel(ld.form).toLowerCase()}</div>`));
assert.ok(ov.includes(LOAD_INFO.tsb), 'Form explains itself in an info tip');
assert.equal(tileOf(ov, 'FTP'), '250 W · 3.1 W/kg');
assert.equal(tileOf(ovPhone, 'FTP'), '250 W');
assert.match(ovPhone, /<div class="os">3\.1 W\/kg<\/div>/);
assert.match(ov, /<b class="up">\+10 W<\/b> since Nov 17/, 'FTP change since the oldest ride in 90 days (the FTP it was ridden at)');
assert.match(overviewHtml(now, false, { ...v, settings: { ...v.settings, ftp: 240 } }), /same since Nov 17/);
const ovNone = overviewHtml(now, false, { ...v, rows: [] });
assert.equal(tileOf(ovNone, 'This week'), `0:00 / ${fmtHours(planSec)}`);
assert.doesNotMatch(ovNone, /ov-ftp/, 'no ride with an FTP: no FTP line');
assert.equal(tileOf(overviewHtml(now, false, { ...v, plan: null, rows: [] }), 'This week'), '0:00', 'no plan: no planned hours');
// the FTP line stays inside its 200-wide box at any time of day: a ride from earlier today sits at local noon (day keys),
// which is after `now` in the morning (was drawn to x 228.6 at 9 am and clipped)
const ftpXs = (h) => { const d = h.match(/<div class="ov-ftp">.*?<path d="([^"]*)" vector-effect/s)[1]; return [...d.matchAll(/[MH](-?[\d.]+)/g)].map((m) => +m[1]); };
for (let hr = 0; hr < 24; hr++) {
  const at = new Date(2026, 10, 18, hr, 30);
  for (const ph of [false, true]) {
    const xs = ftpXs(overviewHtml(at, ph, v));
    assert.ok(xs.every((x) => x >= 0 && x <= 200), `FTP line at ${hr}:30 ${ph ? 'phone' : 'desktop'}: x ${xs.join(' ')}`);
    assert.equal(xs.at(-1), 200, 'the line ends at today, on the right edge');
  }
}
ok('overview tiles: three tiles and the phone coach card, this week done vs planned and its dots, form vs stats.js, FTP and its change');

// ---- Calendar: month grid and the selected day's detail
const grid = (ym, sel = '2026-11-18', x = v) => calGridHtml(ym, sel, x).split('<div class="cal-cell ').slice(1).map((c) => ({
  cls: c.slice(0, c.indexOf('"')).replace(/\s+/g, ' ').trim(), day: c.match(/data-day="(.*?)"/)[1],
  rest: c.slice(c.indexOf('</div>') + 6).replace(/<[^>]+>/g, '|').replace(/\|+/g, '|').replace(/\s+/g, ' ').trim(),
}));
const nov = grid('2026-11');
assert.equal(count(calGridHtml('2026-11', '2026-11-18', v), /class="cal-dow"/g), 7);
assert.deepEqual([nov.length, nov[0].day, nov.at(-1).day], [36, '2026-10-26', '2026-11-30'], 'Monday first; the sixth row only as far as the month goes');
assert.deepEqual([grid('2026-06').length, grid('2026-06')[0].day], [35, '2026-06-01'], 'a month starting on a Monday');
assert.deepEqual([grid('2026-02').length, grid('2026-02').at(-1).day], [35, '2026-03-01']);
const cellOf = (day) => nov.find((c) => c.day === day);
assert.equal(cellOf('2026-10-31').cls, 'other');
assert.equal(cellOf('2026-11-18').cls, 'today sel');
assert.equal(grid('2026-11', '2026-11-03').find((c) => c.day === '2026-11-03').cls, 'sel');
const mins = (id) => Math.round(totalDuration(W(id)) / 60);
assert.equal(cellOf('2026-11-16').rest, `|${W('z2-60').name}|${mins('z2-60')}'|missed|`);
assert.equal(cellOf('2026-11-17').rest, `|${W('vo2-30-15').name}|${mins('vo2-30-15')}'|&#10003; 72 TSS|`);
assert.equal(cellOf('2026-11-18').rest, `|${ss.name}|${mins(ss.id)}'|&#10003; 15 TSS|`);
assert.equal(cellOf('2026-11-19').rest, '|Rest|');
assert.equal(cellOf('2026-11-20').rest, '|Strength|');
assert.equal(cellOf('2026-11-22').rest, `|${W('z2-90').name}|${mins('z2-90')}'|optional|`);
assert.equal(cellOf('2026-11-25').rest, '|');
assert.ok(calGridHtml('2026-11', '2026-11-18', v).includes(`<div class="cal-num">18</div><div class="cal-chip" style="--c:zone(${+ssWork.toFixed(3)})">`));
ok('month grid: Monday first, five or six rows, other-month days, today and selected, chips, done / missed / optional');

const det = (day, x = v) => calDayHtml(day, x);
const tday = det('2026-11-18');
assert.ok(tday.startsWith(`<h3>Wednesday, November 18</h3><div class="cal-wo"><div class="wo-top"><div class="wo-name">Sweet spot 3 x 12</div><div class="wo-meta">${woMeta(W('sweetspot-3x12'))}</div>`));
assert.match(tday, /<svg class="profile" viewBox="0 0 600 60" /);
assert.match(tday, /<p><b>Coach:<\/b> Steady &lt;not&gt; heroic\.<\/p>/);
assert.match(tday, /<button class="primary small" data-startday="2026-11-18">Start<\/button>/);
assert.doesNotMatch(tday, /WHOOP|recovery/i, 'no WHOOP line (Nov 28)');
assert.match(tday, /&#10003; <b>Free &lt;ride&gt;<\/b> &middot; 1:00:00 &middot; TSS 15.*data-ride="2026-11-18T0715"/s, 'other rides that day, with See ride');
const dn = det('2026-11-17');
assert.match(dn, /<span class="ok">Done\.<\/span> VO2max 30\/15 x 3 sets<\/div>/);
assert.equal(count(dn, /data-startday/g), 0, 'ridden: no Start');
assert.match(dn, /class="primary small cal-see-main" data-ride="2026-11-17T1830"/);
assert.match(dn, /&#10003; <b>Evening spin<\/b>/, 'the other ride that day is still listed');
assert.equal(count(dn, /<b>VO2<\/b>/g), 0, 'the done workout is not listed twice');
assert.match(det('2026-11-16'), /<p class="cal-missed-line">Missed\.<\/p>\s*<button class="ghost small" data-startday="2026-11-16">Ride it now<\/button>/);
assert.doesNotMatch(det('2026-11-16', { ...v, plan: { ...v.plan, notes: { '2026-11-16': 'old note' } } }), /old note/, 'no pre-ride note on a past day');
assert.match(det('2026-11-21'), /<button class="primary small" data-startday="2026-11-21">Ride it now<\/button>/);
assert.match(det('2026-11-19'), /<p class="muted">Rest day\.<\/p><p class="coach-call"><span class="tag coach">coach &middot; Rest instead<\/span>/);
assert.match(det('2026-11-20'), /Strength day: no ride planned\./);
assert.match(det('2026-12-30'), /^<h3>Wednesday, December 30<\/h3><p class="muted">Nothing planned\.<\/p>$/);
const hrOnly = det('2026-12-01', { ...v, rows: [ride('2026-12-01T1000', { name: 'Outdoor', np: null, tss: 40, tssFrom: 'hr', avgHr: 130 })] });
assert.match(hrOnly, /TSS 40 \(from HR\) &middot; HR 130/);
assert.doesNotMatch(hrOnly, /NP/);
assert.match(det('2026-11-17', { ...v, rows: [ride('2026-11-17T1830', { workoutId: 'vo2-30-15', compliance: { avg: 99, min: 98, reps: 30 }, start: '2026-11-17T18:30:00' })] }), /All 30 reps on target\. Ridden at /);
ok("day detail: plan with coach note and Start, done result first, missed, rest with the coach's call, strength, nothing, other rides");

assert.deepEqual([0, 29, 31, 3600, 5399, 36000].map(fmtHours), ['0:00', '0:00', '0:01', '1:00', '1:30', '10:00']);
assert.match(BIKE_ICO, /^<svg class="bike-ico"[^]*<g class="crank">[^]*<\/svg>$/);
ok('hours and the bike icon');

// a signed-in rider with an empty plan (launch session 5): "No plan yet", Free ride and the Workouts library
assert.equal(planEmpty(null, '2026-11-18'), true);
assert.equal(planEmpty({ days: {} }, '2026-11-18'), true);
assert.equal(planEmpty({ days: { '2026-11-17': 'z2-60' } }, '2026-11-18'), true, 'only past days: ran out');
assert.equal(planEmpty({ days: { '2026-11-18': 'rest' } }, '2026-11-18'), false);
assert.equal(planEmpty({ days: { '2026-11-30': 'z2-60' } }, '2026-11-18'), false);
assert.equal(planEmpty({ days: { '2026-11-30': '' } }, '2026-11-18'), true);
{
  const empty = { ...v, plan: { name: 'My plan', ftp: 150, days: {} } };
  const day = dayInfo('2026-11-18', { ...empty, rows: [] });
  const html = heroOffBody(day, 'Wed, Nov 18', empty, true, '<button id="btn-free">Start free ride</button>');
  assert.match(html, /No plan yet/);
  assert.match(html, /id="btn-free"/);
  assert.match(html, /id="hero-library"[^>]*>.*Workouts<span class="wide-only"> library/, 'Workouts library (Workouts on the phone)');
  assert.match(html, /id="hero-starter"/, 'the place session 6 fills');
  assert.doesNotMatch(html, /Nothing planned|D-pad/);
  const out = heroOffBody(day, 'Wed, Nov 18', empty, false, '<button id="btn-free"></button>');
  assert.match(out, /Nothing planned/, 'signed out: the old hero');
  assert.doesNotMatch(out, /No plan yet|hero-library/);
  const later = { ...v, plan: { days: { '2026-11-25': 'z2-60' } } };
  assert.match(heroOffBody(dayInfo('2026-11-18', later), 'Wed', later, true, ''), /Nothing planned/, 'a plan with days ahead');
  assert.match(heroOffBody(dayInfo('2026-11-19', v), 'Thu', v, true, ''), /Rest day/);
  const doneEmpty = heroOffBody(dayInfo('2026-11-18', { ...empty, rows: v.rows }), 'Wed', empty, true, '');
  assert.match(doneEmpty, /No plan yet[^]*Free &lt;ride&gt;/, 'a free ride today shows under it');
}
ok('No plan yet: an empty plan signed in, Nothing planned otherwise');

// ---- a day with several sessions (launch session 9): a ride plus strength, a double day
{
  const mv = {
    ...v,
    plan: {
      days: {
        '2026-11-16': ['vo2-4x4-108', 'z2-45'], // past: one ridden, one missed
        '2026-11-17': ['z2-45', 'strength'], // past: ridden
        '2026-11-18': ['strength', 'z2-45', 'vo2-4x4-108'], // today: the z2 done, the VO2 still open
        '2026-11-19': ['z2-45', 'z2-45'], // ahead: a double day of the same ride
        '2026-11-20': ['strength', 'gone-workout'], // the ride is gone from the library: a strength day
        '2026-11-21': ['strength'], // a one-item list: as a plain strength day
      },
      notes: { '2026-11-18': 'Easy spin first.' },
    },
    rows: [
      ride('2026-11-18T1900', { name: 'Free spin', tss: 9 }),
      ride('2026-11-18T0700', { name: 'Zone 2', workoutId: 'z2-45', tss: 31 }),
      ride('2026-11-17T1800', { name: 'Zone 2', workoutId: 'z2-45', tss: 30 }),
      ride('2026-11-16T0700', { name: 'Zone 2', workoutId: 'z2-45', tss: 33 }),
    ],
  };
  const today = dayInfo('2026-11-18', mv);
  assert.deepEqual(today.entries, ['strength', 'z2-45', 'vo2-4x4-108']);
  assert.equal(today.workout.id, 'z2-45', 'workout = the first planned ride');
  assert.deepEqual(today.rides.map((x) => [x.id, x.index, x.ride?.id ?? null, x.exact]), [['z2-45', 1, '2026-11-18T0700', true], ['vo2-4x4-108', 2, null, false]]);
  assert.deepEqual([today.multi, today.finished, today.kind], [true, false, 'ride']);
  assert.deepEqual(today.extra.map((x) => x.name), ['Free spin']);
  assert.deepEqual([dayInfo('2026-11-17', mv).finished, dayInfo('2026-11-16', mv).finished], [true, false]);
  const gone = dayInfo('2026-11-20', mv);
  assert.deepEqual([gone.multi, gone.kind, gone.workout], [false, 'strength', null], 'a list whose ride is gone reads as a strength day');
  assert.deepEqual([dayInfo('2026-11-21', mv).kind, dayInfo('2026-11-21', mv).multi], ['strength', false]);
  ok('day facts with several sessions: every ride and the ride that counts for it, finished when every ride is ridden');

  // plan done: every planned ride once, today only once ridden, strength never missed
  assert.deepEqual(planDone(new Date(2026, 10, 18, 9), mv, 3), { done: 3, planned: 4 }, 'Mon 1 of 2, Tue 1 of 1, today the ridden z2 only');
  ok('plan done counts each planned ride of a day');

  // Next days cards and the month grid: every entry, the day's state
  const c16 = dayCardHtml(dayInfo('2026-11-16', mv), mv);
  assert.match(c16, /class="day multi past /);
  assert.equal(count(c16, /class="d-entry/g), 2);
  assert.match(c16, /class="d-entry" style="--c:zone[^"]*"><div class="d-name">VO2max 4 x 4 min/);
  assert.match(c16, /class="d-entry ridden"[^>]*><div class="d-name">Zone 2, 45 min/);
  assert.match(c16, /<div class="d-missed">1 of 2 missed<\/div>/);
  const c17 = dayCardHtml(dayInfo('2026-11-17', mv), mv);
  assert.match(c17, /<div class="d-entry plain"><div class="d-name muted">Strength<\/div><\/div>/);
  assert.match(c17, /&#10003; Done &middot; 30 TSS/);
  const c19 = dayCardHtml(dayInfo('2026-11-19', mv), mv);
  assert.equal(count(c19, /Zone 2, 45 min/g), 2);
  assert.doesNotMatch(c19, /d-done|d-missed/);
  assert.match(dayCardHtml(dayInfo('2026-11-21', mv), mv), /class="day nowo/, 'a one-item strength list: the plain strength card');
  const grid = calGridHtml('2026-11', '2026-11-18', mv);
  const cell = (k) => grid.match(new RegExp(`<div class="cal-cell[^"]*" data-day="${k}">[^]*?</div>\\s*(?=<div class="cal-cell|$)`))[0];
  assert.equal(count(cell('2026-11-18'), /class="cal-chip/g), 3);
  assert.match(cell('2026-11-18'), /<div class="cal-chip ghost">Strength<\/div><div class="cal-chip" style="--c:[^"]+">Zone 2, 45 min<span>45'/);
  assert.match(cell('2026-11-18'), /<div class="cal-done">&#10003; 1 of 2<\/div>/);
  assert.match(cell('2026-11-17'), /<div class="cal-done">&#10003; 30 TSS<\/div>/);
  assert.match(cell('2026-11-16'), /<div class="cal-missed">1 of 2 missed<\/div>/);
  ok('Next days and the month grid show every entry and the day\'s state');

  // the day detail: every entry in order, each ride its own button; ridden as planned shows the result
  const det = calDayHtml('2026-11-18', mv);
  assert.match(det, /<p class="cal-note"><b>Coach:<\/b> Easy spin first\.<\/p>/);
  assert.ok(det.indexOf('Strength session.') < det.indexOf('Done.</span> Zone 2') && det.indexOf('Done.</span> Zone 2') < det.indexOf('VO2max 4 x 4'), 'in the day\'s order');
  assert.match(det, /data-startentry="2">Start</);
  assert.doesNotMatch(det, /data-startentry="1"/, 'the ridden one has no Start');
  assert.match(det, /class="cal-prof prof-hover" data-entry="1"/);
  assert.match(det, /cal-ride">&#10003; <b>Free spin<\/b>/, 'a ride that counts for no entry is listed');
  assert.doesNotMatch(det, /cal-ride">&#10003; <b>Zone 2/);
  assert.match(calDayHtml('2026-11-16', mv), /Missed\./);
  assert.match(calDayHtml('2026-11-19', mv), /data-startentry="0">Ride it now<[^]*data-startentry="1">Ride it now</);
  ok('day detail with several sessions: in order, a Start per open ride, results for ridden ones, other rides listed');

  // Today: the first open ride is the hero, the rest under it
  const more = heroMoreHtml(today, 2, mv);
  assert.match(more, /<div class="hero-more" aria-label="Also today"><div class="hm-head">Also today<\/div>/);
  assert.match(more, /class="hm-row plain"><span class="hm-dot"><\/span><div class="hm-text"><div class="hm-name">Strength/);
  assert.match(more, /class="hm-row ridden"[^]*Zone 2, 45 min[^]*&#10003;<\/span> Done &middot; 31 TSS<\/span><button class="ghost small hm-see" data-ride="2026-11-18T0700">/);
  assert.doesNotMatch(more, /VO2max/, 'the hero\'s own entry is not repeated');
  assert.match(heroMoreHtml(today, 1, mv), /data-entry="2"/, 'an open ride gets its own Start');
  assert.equal(heroMoreHtml(dayInfo('2026-11-21', mv), 0, mv), '', 'nothing else that day: nothing under the hero');
  const body = heroRideBody(W('vo2-4x4-108'), today, 'Wed, Nov 18', mv, '<button id="btn-free"></button>', today.extra[0]);
  assert.match(body, /<h2 class="hero-name">VO2max 4 x 4 min/);
  assert.match(body, /Coach:<\/b> Easy spin first\./);
  assert.match(body, /&#10003;<\/span> Free spin &middot; 9 TSS/, 'the free ride as a pill');
  ok('Today with several sessions: the open ride up front, other entries under it with their own Start');
}

console.log(`today: ${n} tests passed`);
