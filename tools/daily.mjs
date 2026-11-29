// Daily coach brief:  node tools/daily.mjs <path-to-rodillo-data> [YYYY-MM-DD]
// Validate after edits: node tools/daily.mjs <path-to-rodillo-data> --check
//
// Prints everything the morning coach run needs to decide whether to keep, scale or
// swap today's session: ride load (form, how fast fatigue is building), interval compliance
// by session type, plan vs done, and the plan for the next 7 days with each workout's
// duration, TSS and intensity. WHOOP left the coach on Nov 28, 2026 (Agustín quit WHOOP).
import fs from 'node:fs';
import path from 'node:path';
import { loadSeries, formLabel } from '../js/stats.js';
import { flatten, totalDuration, estimateTSS } from '../js/engine/workout.js';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dir = path.resolve(process.argv[2] || '../rodillo-data');
const check = process.argv.includes('--check');
const argDate = process.argv.slice(3).find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
const austinToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const today = argDate || austinToday();

const readJson = (p, fallback = null) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback);
const addDays = (key, n) => { const d = new Date(key + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dow = (key) => new Date(key + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
const r1 = (x) => (x == null ? '-' : Math.round(x * 10) / 10);

// ---- library: public workouts, overridden/extended by coach/workouts.json
const idx = readJson(path.join(root, 'workouts', 'index.json'));
const library = new Map(idx.workouts.map((f) => { const w = readJson(path.join(root, 'workouts', f)); return [w.id, w]; }));
const coachW = readJson(path.join(dir, 'coach', 'workouts.json'), { version: 1, workouts: [] });
for (const w of coachW.workouts || []) library.set(w.id, { ...w, _coach: true });
// Agustín's own workouts from the in-app builder (rodillo-data workouts/mine.json); the plan may use their ids
const mineW = readJson(path.join(dir, 'workouts', 'mine.json'), { workouts: [] });
for (const w of mineW.workouts || []) if (!library.has(w.id)) library.set(w.id, { ...w, _mine: true });
const plan = readJson(path.join(dir, 'coach', 'plan.json')) || readJson(path.join(root, 'plans', 'current.json'));

// HARD = intensity tags, or ERG work of 2 min+ at 88%+ FTP
function isHard(w) {
  if (!w) return false;
  const segs = flatten(w, plan.ftp || 200);
  return (w.tags || []).some((t) => ['vo2', 'threshold', 'test', 'max'].includes(t)) || segs.some((s) => s.kind === 'erg' && s.dur >= 120 && (s.from + s.to) / 2 >= 0.88);
}

function describe(w) {
  const segs = flatten(w, plan.ftp || 200);
  const ergWork = segs.filter((s) => s.kind === 'erg' && s.dur >= 30).map((s) => (s.from + s.to) / 2);
  const peak = ergWork.length ? Math.max(...ergWork) : null;
  const hard = isHard(w);
  const sim = segs.every((s) => s.kind === 'sim');
  return `${w.name} [${w.id}${w._coach ? ', coach' : ''}] ${Math.round(totalDuration(w) / 60)} min, ~${estimateTSS(w) ?? '?'} TSS, ${sim ? 'slope mode' : `peak ${Math.round(peak * 100)}% FTP`}${hard ? ', HARD' : ''}`;
}

// ---- --check: every plan entry must resolve; every coach workout must flatten
if (check) {
  const errs = [];
  for (const [k, v] of Object.entries(plan.days || {})) {
    if (['rest', 'strength'].includes(v)) continue;
    if (!library.has(v)) errs.push(`plan ${k}: unknown workout "${v}"`);
  }
  for (const w of coachW.workouts || []) {
    try { if (!flatten(w).length) errs.push(`workout ${w.id}: no steps`); } catch (e) { errs.push(`workout ${w.id}: ${e.message}`); }
    if (!w.id || !w.name) errs.push('a coach workout is missing id or name');
  }
  if (plan.maxMinutes) {
    for (const [k, v] of Object.entries(plan.days || {})) {
      const w = library.get(v);
      if (w && totalDuration(w) > plan.maxMinutes * 60 + 30) errs.push(`plan ${k}: ${v} is ${Math.round(totalDuration(w) / 60)} min, over the ${plan.maxMinutes}-min cap`);
    }
  }
  for (const [k, v] of Object.entries(plan.daily || {})) {
    if (!['kept', 'scaled', 'swapped', 'moved', 'rest'].includes(v.action)) errs.push(`daily ${k}: bad action "${v.action}"`);
    if (!v.reason) errs.push(`daily ${k}: missing reason`);
  }
  if (errs.length) { console.error('PLAN CHECK FAILED\n' + errs.join('\n')); process.exit(1); }
  console.log(`Plan OK: ${Object.keys(plan.days).length} days, ${(coachW.workouts || []).length} coach workouts, ${Object.keys(plan.daily || {}).length} daily decisions.`);
  process.exit(0);
}

console.log(`# Coach brief for ${dow(today)} ${today} (Austin)\n`);

// ---- Ride load
const rides = (readJson(path.join(dir, 'index.json'), { rides: [] }).rides || []).filter((r) => r.source !== 'demo');
if (rides.length) {
  const s = loadSeries(rides, new Date(today + 'T12:00:00')).at(-1);
  console.log(`Ride load (${rides.length} rides on file, ${rides.filter((r) => r.tags?.includes("imported")).length} imported from Strava/Garmin): CTL ${s.ctl}  ATL ${s.atl}  TSB ${s.tsb} (${formLabel(s.tsb)})`);
} else console.log('Ride load: no rides on file yet.');
console.log('Rides last 10 days:');
const since = addDays(today, -10);
const recent = rides.filter((r) => r.id.slice(0, 10) >= since && r.id.slice(0, 10) <= today);
if (!recent.length) console.log('  none');
for (const r of recent) {
  const c = r.compliance ? ` intervals ${r.compliance.avg}% (min ${r.compliance.min}%, ${r.compliance.reps} reps)` : '';
  console.log(`  ${r.id.slice(0, 10)} ${dow(r.id.slice(0, 10))}  ${r.name}${r.workoutId ? ` [${r.workoutId}]` : ''}  ${Math.round(r.durSec / 60)} min  TSS ${r.tss}${r.tssFrom === "hr" ? " (HR)" : ""}  IF ${r.if ?? "-"}  HR ${r.avgHr ?? '-'}${c}${r.decoupling != null ? ` drift ${r.decoupling}%` : ''}`);
}
const lastRamp = rides.filter((r) => r.workoutId === 'ramp-test' && r.bests?.[60]).at(-1);
if (lastRamp) {
  const newFtp = Math.round(lastRamp.bests[60] * 0.75);
  // the app now asks after the ride: Update writes ftpSetAt, Keep writes ftpDeclinedAt; either one settles it
  const day = lastRamp.id.slice(0, 10);
  const pending = !((plan.ftpSetAt || '') >= day || (plan.ftpDeclinedAt || '') >= day);
  console.log(`  Last ramp test ${lastRamp.id.slice(0, 10)}: best 1-min ${lastRamp.bests[60]} W -> FTP ${newFtp} W${pending ? '  >> NOT YET IN PLAN: set plan.ftp and plan.ftpSetAt (see DAILY.md step 3)' : ''}`);
}
// ---- Form and compliance (DAILY.md "Signals"): load rows are as of the START of each day
const series = loadSeries(rides, new Date(today + 'T12:00:00'), 60);
const now = series.at(-1), weekAgo = series.at(-8);
if (now) {
  const tsb = Math.round(now.tsb);
  const band = tsb <= -25 ? 'HEAVY' : tsb <= -15 ? 'LOW' : 'OK';
  console.log(`\nForm this morning: TSB ${tsb} -> ${band}${band === 'HEAVY' ? '  >> HEAVY: HARD sessions follow the heavy rules' : band === 'LOW' ? '  >> LOW: HARD sessions kept with a back-off tip' : ''}`);
  if (weekAgo) console.log(`  Fatigue (ATL) ${r1(weekAgo.atl)} -> ${r1(now.atl)} over 7 days (${now.atl - weekAgo.atl >= 0 ? '+' : ''}${r1(now.atl - weekAgo.atl)}), fitness (CTL) ${r1(weekAgo.ctl)} -> ${r1(now.ctl)}`);
}
// session type of a workout, for "last ride of the same type"
const typeOf = (w) => {
  if (!w) return null;
  const t = w.tags || [];
  if (t.includes('test') || t.includes('max')) return 'test';
  if (t.includes('vo2')) return 'VO2';
  if (t.includes('climb') || t.includes('strength') || w.id.startsWith('mtb-') || t.includes('threshold')) return 'MTB / threshold';
  if (t.includes('tempo')) return 'tempo';
  return 'endurance';
};
const woOf = (id) => library.get(id) || (id && library.get(id.replace(/-\d+$/, '')));
const scored = rides.filter((r) => r.workoutId && r.compliance && r.id.slice(0, 10) < today && r.id.slice(0, 10) >= addDays(today, -42));
console.log('Interval compliance, last ride of each type (6 weeks):');
const lastOfType = new Map();
for (const r of scored) lastOfType.set(typeOf(woOf(r.workoutId)), r); // rides are oldest first: the last one wins
if (!lastOfType.size) console.log('  none');
for (const [type, r] of lastOfType) console.log(`  ${type}: ${r.id.slice(0, 10)} ${r.workoutId}  avg ${r.compliance.avg}%, min ${r.compliance.min}%${r.compliance.min < 90 ? '  >> UNDER 90%' : ''}`);
const todayW = woOf(plan.days?.[today]);
if (todayW) {
  const last = lastOfType.get(typeOf(todayW));
  console.log(`  Today is ${typeOf(todayW)}${isHard(todayW) ? ' (HARD)' : ''}: last of this type ${last ? `min ${last.compliance.min}%${last.compliance.min < 90 ? ' >> SCALE TO 97% (ERG only)' : ''}` : 'none on file'}`);
}
const hardScored = scored.filter((r) => isHard(woOf(r.workoutId))).slice(-2);
if (hardScored.length === 2) {
  const both = hardScored.every((r) => r.compliance.min < 90);
  console.log(`  Last 2 HARD rides: min ${hardScored.map((r) => `${r.compliance.min}% (${r.id.slice(0, 10)})`).join(', ')}${both ? '  >> BOTH UNDER 90%: next HARD ride becomes z2-45' : ''}`);
}
const rodeToday = rides.some((r) => r.id.slice(0, 10) === today && r.durSec >= 600);
if (rodeToday) console.log(`  >> Already rode today: do NOT change today.`);

// ---- Planned vs done, last 7 days
// A day counts as ridden only when a ride used the planned workout (or a scaled copy, "<id>-<pct>").
// Any other ride that day is a substitute, not the session.
const ridesOn = (k) => rides.filter((r) => r.id.slice(0, 10) === k && r.durSec >= 600);
const rodePlanned = (k, v) => ridesOn(k).some((r) => r.workoutId && (r.workoutId === v || r.workoutId.startsWith(v + '-')));
const isOptional = (k) => (plan.optional || []).includes(k);
console.log('\nPlan vs done, last 7 days:');
for (let i = -7; i < 0; i++) {
  const k = addDays(today, i), v = plan.days?.[k];
  if (!v || v === 'rest' || v === 'strength') { console.log(`  ${k} ${dow(k)}  ${v || '-'}`); continue; }
  const done = ridesOn(k), tag = `${v}${isHard(library.get(v)) ? ' (HARD)' : ''}${isOptional(k) ? ' (optional)' : ''}`;
  const status = rodePlanned(k, v) ? 'AS PLANNED: ' + done.map((r) => `${r.name} TSS ${r.tss}`).join(', ')
    : done.length ? 'SUBSTITUTED, rode ' + done.map((r) => `${r.name}${r.workoutId ? ` [${r.workoutId}]` : ''} TSS ${r.tss}`).join(', ') + ' instead'
      : 'NOT RIDDEN';
  console.log(`  ${k} ${dow(k)}  ${tag}  ${status}`);
}

// ---- HARD sessions missed earlier this Mon-Sun week (DAILY.md "Missed sessions")
// Not made up yet = the workout isn't ridden on a later day, nor planned again from today on, this week.
const monday = addDays(today, -((new Date(today + 'T12:00:00Z').getUTCDay() + 6) % 7));
const sunday = addDays(monday, 6);
const missed = [];
for (let k = monday; k < today; k = addDays(k, 1)) {
  const v = plan.days?.[k];
  if (!v || ['rest', 'strength'].includes(v) || isOptional(k) || !isHard(library.get(v)) || rodePlanned(k, v)) continue;
  let madeUp = false;
  for (let j = addDays(k, 1); j <= sunday; j = addDays(j, 1)) {
    if (j < today ? rodePlanned(j, v) : plan.days?.[j] === v) madeUp = true;
  }
  if (!madeUp) missed.push({ k, v, subs: ridesOn(k) });
}
for (const m of missed) {
  const what = m.subs.length ? `rode ${m.subs.map((r) => r.name).join(', ')} instead` : 'not ridden';
  console.log(`  >> MISSED HARD SESSION THIS WEEK: ${dow(m.k)} ${m.k} ${m.v} (${what}). Apply DAILY.md "Missed sessions".`);
}

// ---- Next 7 days
console.log(`\nPlan "${plan.name}" (FTP ${plan.ftp} W${plan.ftpSetAt ? `, set ${plan.ftpSetAt}${plan.ftpSource ? ` from ${plan.ftpSource}` : ''}` : ', not tested yet'}${plan.maxMinutes ? `, max ${plan.maxMinutes} min per ride` : ''}), today + 6:`);
for (let i = 0; i < 7; i++) {
  const k = addDays(today, i), v = plan.days?.[k];
  const w = v && library.get(v);
  const what = !v ? 'nothing planned' : w ? describe(w) : v;
  const note = plan.notes?.[k] ? `\n      note: ${plan.notes[k]}` : '';
  const d = plan.daily?.[k] ? `\n      already decided: ${plan.daily[k].action}: ${plan.daily[k].reason}` : '';
  console.log(`  ${i === 0 ? '>' : ' '} ${k} ${dow(k)}  ${what}${note}${d}`);
}

console.log('\nDecisions on file (last 5):');
const dec = Object.entries(plan.daily || {}).sort().slice(-5);
if (!dec.length) console.log('  none');
for (const [k, v] of dec) console.log(`  ${k} ${v.action}${v.from ? ` (from ${v.from})` : ''}: ${v.reason}`);
