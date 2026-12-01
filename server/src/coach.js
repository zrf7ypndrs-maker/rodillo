// @ts-check
// What the MCP tools say and do with a rider's data (launch session 8): pure functions, data in and answers out, no
// D1 or R2 (src/tools.js reads and writes; test/unit.mjs tests these directly). Numbers come from the app's own
// js/stats.js and the workout engine, so Fitness, Fatigue and Form here are the ones the Training tab shows; plan
// writes go through the one plan check (js/plancheck.js checkPlan), never a copy of its rules.
import { loadSeries, loadNow, formLabel, tssByZone, zoneTotals, powerCurve, ftpEstimate } from '../../js/stats.js';
import { flatten, totalDuration, estimateTSS } from '../../js/engine/workout.js';
import { checkPlan, isHard, NOT_RIDES, DAILY_ACTIONS } from '../../js/plancheck.js';
import { ZONES } from '../../js/zones.js';

/** @typedef {import('../../js/types.js').Workout} Workout */
/** @typedef {import('../../js/types.js').Plan} Plan */
/** @typedef {import('../../js/types.js').RideSummary} RideSummary */
/** @typedef {{ w: Workout, source: 'library' | 'coach' | 'mine' }} Entry */
/** @typedef {Map<string, Entry>} Library */

/** Until a rider's app has sent its time zone (settings.timeZone), "today" is Austin's: Agustín's, and the old coach's. */
export const FALLBACK_TZ = 'America/Chicago';
/** Coach workouts the assistant adds start with this, so they never take a library or Mine id. */
export const COACH_PREFIX = 'coach-';
export const COACH_ID = /^coach-[a-z0-9][a-z0-9-]{0,58}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A valid IANA time zone name, or null. @param {unknown} tz */
export function validTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return null;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return null; }
}

/** The rider's time zone and whether it's the fallback. @param {Plan | null} plan */
export function riderTz(plan) {
  const tz = validTz(plan?.settings?.timeZone);
  return tz ? { tz, fallback: false } : { tz: FALLBACK_TZ, fallback: true };
}

/** The day key (YYYY-MM-DD) of an instant in a time zone. @param {number} ms @param {string} tz */
export const dayIn = (ms, tz) => new Date(ms).toLocaleDateString('en-CA', { timeZone: tz });

/** Day arithmetic on keys, independent of the Worker's own zone. @param {string} key @param {number} n */
export function addDays(key, n) {
  const d = new Date(`${key}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** Mon..Sun of a key. @param {string} key */
export const weekday = (key) => new Date(`${key}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
/** Monday of a key's week. @param {string} key */
export const mondayOf = (key) => addDays(key, -((new Date(`${key}T12:00:00Z`).getUTCDay() + 6) % 7));
/** A real calendar day key. @param {unknown} k */
export const isDay = (k) => typeof k === 'string' && DAY.test(k) && new Date(`${k}T12:00:00Z`).toISOString().slice(0, 10) === k;

/**
 * Every workout a plan may use: the public library, the coach's workouts (a coach workout with a library id replaces
 * it, as tools/daily.mjs has always done), then the rider's own (Mine), which never replace either.
 * @param {Workout[]} library @param {Workout[]} [coach] @param {Workout[]} [mine]
 * @returns {Library}
 */
export function buildLibrary(library, coach = [], mine = []) {
  /** @type {Library} */
  const m = new Map();
  for (const w of library) if (w?.id) m.set(w.id, { w, source: 'library' });
  for (const w of coach) if (w?.id) m.set(w.id, { w, source: 'coach' });
  for (const w of mine) if (w?.id && !m.has(w.id)) m.set(w.id, { w, source: 'mine' });
  return m;
}
/** @param {Library} lib */
const workoutsOf = (lib) => new Map([...lib].map(([k, e]) => [k, e.w]));

/** One workout as the tools describe it. @param {Entry} e @param {number} ftp */
export function workoutInfo(e, ftp = 200) {
  const segs = flatten(e.w, ftp);
  const slope = segs.length > 0 && segs.every((s) => s.kind === 'sim');
  return {
    id: e.w.id, name: e.w.name, source: e.source, mode: slope ? 'slope' : 'ERG', minutes: Math.round(totalDuration(e.w) / 60),
    tss: estimateTSS(e.w), ...(slope ? { tssNote: 'estimate: slope rides depend on the rider' } : {}),
    hard: isHard(e.w, ftp), tags: e.w.tags || [],
  };
}

/** The plan's FTP and when and how it was set. @param {Plan | null} plan */
export const ftpOf = (plan) => ({ ftp: plan?.ftp ?? plan?.settings?.ftp ?? null, setAt: plan?.ftpSetAt ?? null, source: plan?.ftpSource ?? null });

/** A ride in one line. @param {RideSummary} r */
export function rideLine(r) {
  const bits = [r.id, r.name || 'Ride'];
  if (r.workoutId) bits.push(`workout ${r.workoutId}`);
  bits.push(`${Math.round((r.durSec || 0) / 60)} min`, `TSS ${Math.round(r.tss || 0)}${r.tssFrom === 'hr' ? ' (from HR)' : ''}`);
  if (r.if) bits.push(`IF ${r.if}`);
  if (r.np) bits.push(`NP ${r.np} W`);
  if (r.avgHr) bits.push(`HR ${r.avgHr}`);
  if (r.compliance) bits.push(`intervals ${r.compliance.avg}% (min ${r.compliance.min}%)`);
  if (r.decoupling != null) bits.push(`drift ${r.decoupling}%`);
  return bits.join(' · ');
}

/** Real rides only (demo rides never count), oldest first. @param {RideSummary[]} rides */
export const realRides = (rides) => rides.filter((r) => r && r.id && r.source !== 'demo').sort((a, b) => (a.id < b.id ? -1 : 1));

/**
 * Fitness, Fatigue and Form as the Training tab shows them: as of the start of `today`, rounded so form = fitness -
 * fatigue (js/stats.js loadSeries and loadNow, the same calls renderTraining() makes).
 * @param {RideSummary[]} rides @param {string} today
 */
export function loadToday(rides, today) {
  const series = loadSeries(rides, new Date(`${today}T12:00`), 120);
  const n = loadNow(series.at(-1));
  return { fitness: n.fitness, fatigue: n.fatigue, form: n.form, state: formLabel(n.form), series };
}

/**
 * Planned rides done as planned over the last `days` days (the Training tab's "Plan done", js/today.js planDone): a
 * planned workout counts as done when a ride that day used that workout id; optional days don't count; today counts
 * only once ridden.
 * @param {Plan | null} plan @param {RideSummary[]} rides @param {string} today @param {Library} lib
 */
export function planDone(plan, rides, today, lib, days = 28) {
  let done = 0, planned = 0;
  const optional = new Set(plan?.optional || []);
  for (let i = days - 1; i >= 0; i--) {
    const k = addDays(today, -i), v = plan?.days?.[k];
    if (!v || NOT_RIDES.includes(v) || !lib.has(v) || optional.has(k)) continue;
    const ok = rides.some((r) => r.id.slice(0, 10) === k && r.workoutId === v);
    if (k === today && !ok) continue;
    planned++;
    if (ok) done++;
  }
  return { done, planned, days };
}

/**
 * Weekly load for the last n Monday-start weeks of the rider's calendar (by ride day, their local day), split by zone
 * with js/stats.js tssByZone like the Training tab's weekly chart.
 * @param {RideSummary[]} rides @param {string} today
 */
export function weeklyLoad(rides, today, n = 8) {
  const out = [];
  const thisMonday = mondayOf(today);
  for (let i = n - 1; i >= 0; i--) {
    const start = addDays(thisMonday, -7 * i), end = addDays(start, 7);
    const rs = rides.filter((r) => r.id.slice(0, 10) >= start && r.id.slice(0, 10) < end);
    const zoneTss = new Array(ZONES.length).fill(0);
    for (const r of rs) tssByZone(r)?.forEach((t, z) => { zoneTss[z] += t; });
    out.push({
      week: start, rides: rs.length, hours: Math.round(rs.reduce((a, r) => a + (r.durSec || 0), 0) / 360) / 10,
      tss: Math.round(rs.reduce((a, r) => a + (r.tss || 0), 0)), tssByZone: zoneTss.map((t) => Math.round(t)),
    });
  }
  return out;
}

/** Seconds per zone as minutes Z1..Z7. @param {RideSummary[]} rides */
const zoneMinutes = (rides) => Object.fromEntries(zoneTotals(rides).map((s, i) => [`Z${i + 1}`, Math.round(s / 60)]));

/** The coach notes split by "## " headings. @param {string} notes */
export function sections(notes) {
  /** @type {{ title: string, body: string }[]} */
  const out = [];
  let cur = { title: '', body: '' };
  for (const line of String(notes || '').split('\n')) {
    const m = line.match(/^#{1,3}\s+(.+?)\s*$/);
    if (m) { if (cur.title || cur.body.trim()) out.push(cur); cur = { title: m[1], body: '' }; } else cur.body += `${line}\n`;
  }
  if (cur.title || cur.body.trim()) out.push(cur);
  return out.map((s) => ({ title: s.title, body: s.body.trim() }));
}
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}… (more in get_notes)` : s);

/**
 * What the briefing quotes from the coach notes: the rider's rules, goal and current block (the sections whose
 * heading says so; the last ones when the notes hold more than one block), and the last lines of the change log.
 * @param {string} notes
 */
export function notesDigest(notes) {
  const all = sections(notes);
  const pick = (re) => [...all].reverse().find((s) => re.test(s.title));
  const rules = pick(/rule/i), goal = pick(/goal/i), block = pick(/block|program|plan/i);
  const log = pick(/change log|changelog|log/i);
  const logLines = (log?.body || '').split('\n').filter((l) => /^\s*[-*]/.test(l)).slice(-5).map((l) => l.replace(/^\s*[-*]\s*/, ''));
  const used = new Set([rules, goal, block, log]);
  const other = all.filter((s) => !used.has(s) && s.body).map((s) => s.title || 'Notes');
  return {
    rules: rules ? clip(rules.body, 900) : null, goal: goal ? clip(goal.body, 400) : null,
    block: block ? clip(`${block.title}\n${block.body}`, 1000) : null, recentChanges: logLines, otherSections: other.slice(0, 8),
    length: String(notes || '').length,
  };
}

/**
 * A plan day as the tools show it.
 * @param {Plan | null} plan @param {string} k @param {Library} lib @param {RideSummary[]} rides @param {number} ftp
 */
export function dayView(plan, k, lib, rides, ftp) {
  const v = plan?.days?.[k] ?? null;
  const e = v && lib.get(v);
  const ridden = rides.filter((r) => r.id.slice(0, 10) === k).map((r) => r.workoutId || r.name);
  return {
    date: k, weekday: weekday(k),
    plan: !v ? null : NOT_RIDES.includes(v) ? v : e ? { id: v, name: e.w.name, minutes: Math.round(totalDuration(e.w) / 60), tss: estimateTSS(e.w), hard: isHard(e.w, ftp) } : { id: v, unknown: true },
    ...(plan?.notes?.[k] ? { note: plan.notes[k] } : {}),
    ...((plan?.optional || []).includes(k) ? { optional: true } : {}),
    ...(plan?.daily?.[k] ? { coachDecision: plan.daily[k] } : {}),
    ...(ridden.length ? { ridden } : {}),
  };
}

/** Whether the rider is new, and how. @param {Plan | null} plan @param {RideSummary[]} rides @param {string} today */
export function newness(plan, rides, today) {
  const future = Object.keys(plan?.days || {}).filter((k) => k >= today).length;
  const anyDays = Object.keys(plan?.days || {}).length;
  const kind = !plan || !anyDays ? 'empty' : plan.starter && plan.starter.end >= today ? 'starter' : future ? 'coached' : 'ended';
  return {
    rides: rides.length, plan: kind, isNew: rides.length === 0 || kind === 'empty' || kind === 'starter',
    ...(plan?.starter ? { starterBlock: plan.starter } : {}),
    firstRunDone: plan?.settings?.setup === 'done',
  };
}

/**
 * get_briefing: everything to start a conversation, in one compact answer.
 * @param {{ plan: Plan | null, notes: string, rides: RideSummary[], lib: Library, now: number, name?: string | null }} o
 */
export function briefing({ plan, notes, rides: all, lib, now, name = null }) {
  const { tz, fallback } = riderTz(plan);
  const today = dayIn(now, tz);
  const rides = realRides(all);
  const f = ftpOf(plan);
  const ftp = f.ftp || 200;
  const load = loadToday(rides, today);
  const week = weeklyLoad(rides, today, 1)[0];
  const status = newness(plan, rides, today);
  const days = Array.from({ length: 8 }, (_, i) => dayView(plan, addDays(today, i), lib, rides, ftp));
  const decisions = Object.entries(plan?.daily || {}).sort(([a], [b]) => (a < b ? -1 : 1)).slice(-5).map(([k, v]) => ({ date: k, ...v }));
  return {
    rider: name || null,
    today, weekday: weekday(today), timeZone: tz,
    ...(fallback ? { timeZoneNote: `The rider's app hasn't sent a time zone yet, so dates use ${FALLBACK_TZ}. Opening Rodillo once fixes it.` } : {}),
    status,
    notes: notesDigest(notes),
    plan: { name: plan?.name ?? null, maxMinutes: plan?.maxMinutes ?? null, ftp: f.ftp, ftpSetAt: f.setAt, ftpSource: f.source },
    todayAndNext7: days,
    load: { fitness: load.fitness, fatigue: load.fatigue, form: load.form, formState: load.state, asOf: `start of ${today}`, thisWeek: week },
    planDone28: planDone(plan, rides, today, lib),
    lastRides: rides.slice(-5).reverse().map(rideLine),
    coachDecisions: decisions,
    ...(status.isNew ? { newRider: newRiderGuide(status) } : {}),
  };
}

/** What to do with a new rider (the friend-setup interview, short). @param {ReturnType<typeof newness>} s */
function newRiderGuide(s) {
  return {
    why: [s.rides === 0 ? 'no rides yet' : null, s.plan === 'empty' ? 'empty plan' : null, s.plan === 'starter' ? 'on a starter block picked in the app' : null].filter(Boolean).join(', '),
    interview: [
      'Goal: event (what, when, how hilly), FTP, climbing, or general fitness',
      'Recent riding: hours a week over 6 to 8 weeks, longest ride, breaks',
      'FTP: known, how and when measured (unknown or over 6 weeks old: start with ramp-test)',
      'Days they can ride indoors, the longest weekday ride (becomes maxMinutes), one longer day?, days that must stay off',
      'Other training (strength, running) and which days; trainer, HR strap, road or MTB',
      'Likes and dislikes; injuries or limits (medical: suggest a doctor, stay conservative); travel in the block',
      'Start date and length (default 4 weeks: 3 building + 1 easier)',
    ],
    coachDefaults: [
      'ramp-test first when FTP is unknown or old',
      '2 hard sessions a week under about 6 h (3 at 6 h or more), 48 h apart, none the day after heavy leg strength',
      'same session types each week with a small step up; the rest Zone 2 (z2-45, z2-60, z2-90)',
      'last week about 60% volume with one short opener, retest if FTP matters',
      'respect their days and cap; "if I feel good" days are optional',
    ],
    then: 'Propose the block week by week in chat, adjust until they agree, then write it with set_days (and add_workout only for sessions the library lacks), write their rules and the block into the notes with log_change, and tell them to open Rodillo.',
  };
}

/**
 * training_load: Fitness, Fatigue and Form now and over time, weekly load, time in zones, compliance.
 * @param {{ plan: Plan | null, rides: RideSummary[], lib: Library, now: number, days?: number }} o
 */
export function trainingLoad({ plan, rides: all, lib, now, days = 42 }) {
  const { tz } = riderTz(plan);
  const today = dayIn(now, tz);
  const rides = realRides(all);
  const span = Math.min(Math.max(Math.round(days) || 42, 7), 120);
  const load = loadToday(rides, today);
  const step = span > 60 ? 7 : span > 21 ? 3 : 1;
  const series = load.series.slice(-span).filter((_, i, a) => (a.length - 1 - i) % step === 0)
    .map((r) => ({ date: r.date, fitness: Math.round(r.ctl), fatigue: Math.round(r.atl), form: Math.round(r.ctl) - Math.round(r.atl), tss: Math.round(r.tss) }));
  const since28 = addDays(today, -27);
  const last28 = rides.filter((r) => r.id.slice(0, 10) >= since28);
  const scored = last28.filter((r) => r.compliance).slice(-6).map((r) => `${r.id.slice(0, 10)} ${r.workoutId || r.name}: avg ${r.compliance.avg}%, min ${r.compliance.min}%`);
  const curve = powerCurve(rides, 90, now);
  return {
    today, timeZone: tz,
    now: { fitness: load.fitness, fatigue: load.fatigue, form: load.form, formState: load.state, asOf: `start of ${today}` },
    series: { everyDays: step, rows: series },
    weekly: weeklyLoad(rides, today, 8),
    timeInZonesMinutes: { thisWeek: zoneMinutes(rides.filter((r) => r.id.slice(0, 10) >= mondayOf(today))), last28Days: zoneMinutes(last28) },
    compliance: { planDone28: planDone(plan, rides, today, lib), intervalsLastRides: scored },
    powerCurve90Days: Object.fromEntries(Object.entries(curve).map(([s, w]) => [`${s}s`, w])),
    ftp: { ...ftpOf(plan), estimates: ftpEstimate(rides, now) },
  };
}

/**
 * A plan range for get_plan: at most 62 days.
 * @param {{ plan: Plan | null, rides: RideSummary[], lib: Library, from: string, to: string }} o
 */
export function planRange({ plan, rides, lib, from, to }) {
  const ftp = ftpOf(plan).ftp || 200;
  const out = [];
  for (let k = from; k <= to && out.length < 62; k = addDays(k, 1)) out.push(dayView(plan, k, lib, realRides(rides), ftp));
  return { name: plan?.name ?? null, maxMinutes: plan?.maxMinutes ?? null, ...ftpOf(plan), days: out };
}

// ------------------------------------------------------------------------------------------------ plan writes

/**
 * @typedef {object} DayChange One day of set_days.
 * @property {string} date
 * @property {string | null} workout a workout id, 'rest', 'strength', or null to clear the day
 * @property {string | null} [note] a coach note; null clears it; left out keeps it
 * @property {boolean} [optional] left out keeps it
 * @property {{ action: string, reason: string } | null} [decision] the daily coach's call for the day (plan.daily, shown on
 *   Today): action kept / scaled / swapped / moved / rest and a short reason; null removes it; left out keeps it
 */

/** What a day holds now, in set_days' own shape (so it can be sent back to undo). @param {Plan} p @param {string} k */
export function dayNow(p, k) {
  return { date: k, workout: p.days?.[k] ?? null, note: p.notes?.[k] ?? null, optional: (p.optional || []).includes(k), decision: p.daily?.[k] ?? null };
}

/**
 * Why set_days' input can't be used, or null. Dates within 60 days back and 400 ahead of today.
 * @param {unknown} days @param {string} today
 */
export function checkDays(days, today) {
  if (!Array.isArray(days) || !days.length) return 'days: a list of { date, workout } (1 to 62 days)';
  if (days.length > 62) return 'days: at most 62 days in one call';
  const seen = new Set();
  for (const d of days) {
    if (!d || typeof d !== 'object') return 'each day is { date, workout, note?, optional? }';
    if (!isDay(d.date)) return `bad date "${d.date}": use YYYY-MM-DD, a real calendar day`;
    if (d.date < addDays(today, -60) || d.date > addDays(today, 400)) return `date ${d.date} is out of range: today is ${today}; use dates from 60 days back to 400 ahead`;
    if (seen.has(d.date)) return `date ${d.date} appears twice`;
    seen.add(d.date);
    if (d.workout !== null && (typeof d.workout !== 'string' || !d.workout || d.workout.length > 80)) return `${d.date}: workout is a workout id, "rest", "strength", or null to clear the day`;
    if (d.note !== undefined && d.note !== null && (typeof d.note !== 'string' || d.note.length > 500)) return `${d.date}: note is text up to 500 characters, or null to remove it`;
    if (d.optional !== undefined && typeof d.optional !== 'boolean') return `${d.date}: optional is true or false`;
    if (d.decision != null && (typeof d.decision !== 'object' || !DAILY_ACTIONS.includes(d.decision.action) || typeof d.decision.reason !== 'string' || !d.decision.reason.trim() || d.decision.reason.length > 300)) return `${d.date}: decision is { action: ${DAILY_ACTIONS.join(' | ')}, reason: up to 300 characters }, or null to remove it`;
  }
  return null;
}

/**
 * Applies set_days to a copy of the plan. Returns the new plan and what each day held before.
 * @param {Plan} plan @param {DayChange[]} days
 */
export function applyDays(plan, days) {
  /** @type {Plan} */
  const p = structuredClone(plan || {});
  const replaced = days.map((d) => dayNow(p, d.date));
  p.days ||= {};
  for (const d of days) {
    if (d.workout === null) delete p.days[d.date]; else p.days[d.date] = d.workout;
    // a container the plan didn't have is made only to add to it, so an undo leaves the plan exactly as it was
    if (d.note === null || d.note === '') { if (p.notes) delete p.notes[d.date]; } else if (d.note !== undefined) (p.notes ||= {})[d.date] = d.note;
    if (d.decision === null) { if (p.daily) delete p.daily[d.date]; } else if (d.decision !== undefined) (p.daily ||= {})[d.date] = { action: d.decision.action, reason: d.decision.reason.trim() };
    if (d.optional === true || (d.optional === false && p.optional)) {
      const set = new Set(p.optional || []);
      if (d.optional) set.add(d.date); else set.delete(d.date);
      p.optional = [...set].sort();
    }
  }
  // a container a removal leaves empty goes too, so undoing an addition leaves no empty notes / daily / optional behind
  for (const k of /** @type {const} */ (['notes', 'daily'])) if (p[k] && !Object.keys(p[k]).length && !(plan && k in plan && !Object.keys(plan[k] || {}).length)) delete p[k];
  if (p.optional && !p.optional.length && !(plan?.optional && !plan.optional.length)) delete p.optional;
  return { plan: p, replaced };
}

/**
 * The plan check for a write: only problems the write adds count (a plan that already had one doesn't block every
 * later change), each as checkPlan says it. Empty = fine.
 * @param {Plan | null} before @param {Plan} after @param {Library} lib @param {Workout[]} coach
 */
export function newProblems(before, after, lib, coach) {
  const map = workoutsOf(lib);
  const old = new Set(before ? checkPlan(before, map, coach) : []);
  return checkPlan(after, map, coach).filter((e) => !old.has(e));
}

/**
 * Why a coach workout can't be added, or null: the id, the fields, and that the workout engine can run it.
 * @param {any} w @param {Library} lib
 */
export function checkWorkout(w, lib) {
  if (!w || typeof w !== 'object') return 'workout: { id, name, steps, description?, tags? }';
  if (typeof w.id !== 'string' || !COACH_ID.test(w.id)) return `id must start with "${COACH_PREFIX}" then lowercase letters, digits and dashes (up to 64 characters), e.g. coach-z2-75`;
  const cur = lib.get(w.id);
  if (cur && cur.source !== 'coach') return `${w.id} is a ${cur.source === 'mine' ? "rider's own (Mine)" : 'library'} workout: pick another id`;
  if (typeof w.name !== 'string' || !w.name.trim() || w.name.length > 80) return 'name: up to 80 characters';
  if (w.description != null && (typeof w.description !== 'string' || w.description.length > 2000)) return 'description: text up to 2000 characters';
  if (w.tags != null && (!Array.isArray(w.tags) || w.tags.some((t) => typeof t !== 'string' || t.length > 30) || w.tags.length > 10)) return 'tags: up to 10 short strings (vo2, threshold, z2, endurance, test, climb, tempo)';
  if (!Array.isArray(w.steps) || !w.steps.length) return 'steps: a list of steps (see the add_workout description)';
  if (JSON.stringify(w).length > 30_000) return 'the workout is too big (30 KB at most)';
  let segs;
  try { segs = flatten(w); } catch (e) { return `the workout engine can't run it: ${/** @type {Error} */ (e).message}`; }
  if (!segs.length) return 'the workout has no steps the engine can run';
  if (segs.some((s) => !(s.dur > 0) && !(s.dist > 0))) return 'every step needs dur (seconds) or dist (metres) above 0';
  const secs = totalDuration(w);
  if (!(secs > 0) || secs > 6 * 3600) return `the workout is ${Math.round(secs / 60)} min: it must be over 0 and at most 6 hours`;
  return null;
}

/** Only the fields a workout file has (nothing else the model sent is stored). @param {any} w @returns {Workout} */
export function cleanWorkout(w) {
  return /** @type {Workout} */ ({
    id: w.id, name: w.name.trim(), ...(w.description ? { description: w.description } : {}), tags: w.tags || [], steps: w.steps,
  });
}

/**
 * The change-log line log_change appends, under the notes' "## Change log" (made at the end if missing).
 * @param {string} notes @param {string} today @param {string} text
 */
export function appendLog(notes, today, text) {
  // the date is ours: a leading date the assistant copied from older lines ("2026-11-20 (chat): ...") is dropped
  const said = text.replace(/\s+/g, ' ').trim().replace(/^\d{4}-\d{2}-\d{2}:?\s*/, '');
  const line = `- ${today}${said.startsWith('(') ? ' ' : ': '}${said}`;
  const base = String(notes || '').trimEnd();
  const at = base.search(/^## Change log\s*$/m);
  if (at < 0) return { notes: `${base}${base ? '\n\n' : ''}## Change log\n${line}\n`, line };
  // the log's own section ends at the next heading (a later block's "# ..." or "## ..."), or at the end
  const from = base.indexOf('\n', at) < 0 ? base.length : base.indexOf('\n', at);
  const next = base.slice(from).search(/^#{1,2} /m);
  if (next < 0) return { notes: `${base}\n${line}\n`, line };
  const cut = from + next;
  return { notes: `${base.slice(0, cut).trimEnd()}\n${line}\n\n${base.slice(cut)}\n`, line };
}
