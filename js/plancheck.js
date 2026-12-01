// @ts-check
// The plan check (launch session 6): what `node tools/daily.mjs <rodillo-data> --check` has always checked, as a pure
// function, so the coach tool, the starter blocks (js/starter.js) and their tests run the same rules. Moved here from
// tools/daily.mjs unchanged: every plan day resolves to a workout (or rest / strength), every coach workout flattens,
// no ride passes the plan's maxMinutes cap (30 s of slack), and every daily decision has a known action and a reason.
// Launch session 9: a day can hold a list of entries (js/planday.js): at most 3, "rest" alone, "strength" once, and
// the cap is per ride, not the day's total.
import { flatten, totalDuration } from './engine/workout.js';
import { NOT_RIDES, MAX_ENTRIES, dayEntries } from './planday.js';

/** @typedef {import('./types.js').Workout} Workout */
/** @typedef {import('./types.js').Plan} Plan */

export { NOT_RIDES };
/** The morning coach's decisions (plan.daily[day].action). */
export const DAILY_ACTIONS = ['kept', 'scaled', 'swapped', 'moved', 'rest'];

/**
 * HARD = intensity tags, or ERG work of 2 min or more at 88% of FTP or more (the coach's 48-hour rule counts these).
 * @param {Workout | null | undefined} w @param {number} [ftp]
 */
export function isHard(w, ftp = 200) {
  if (!w) return false;
  if ((w.tags || []).some((t) => ['vo2', 'threshold', 'test', 'max'].includes(t))) return true;
  return flatten(w, ftp).some((s) => s.kind === 'erg' && s.dur >= 120 && (s.from + s.to) / 2 >= 0.88);
}

/**
 * What's wrong with how a day is stored (a list's own rules), as lines. A one-entry day has none of these.
 * @param {string} k day key @param {unknown} v
 */
export function dayShapeProblems(k, v) {
  if (!Array.isArray(v)) return typeof v === 'string' && v ? [] : [`plan ${k}: unknown workout "${v}"`]; // as before lists
  if (!v.length) return [`plan ${k}: an empty list; leave the day out instead`];
  if (v.some((x) => typeof x !== 'string' || !x)) return [`plan ${k}: each entry is a workout id, "rest" or "strength"`];
  const errs = [];
  if (v.length > MAX_ENTRIES) errs.push(`plan ${k}: ${v.length} sessions, at most ${MAX_ENTRIES} a day`);
  if (v.includes('rest')) errs.push(`plan ${k}: "rest" can't share a day with other sessions`);
  if (v.filter((x) => x === 'strength').length > 1) errs.push(`plan ${k}: "strength" twice, at most once a day`);
  return errs;
}

/**
 * Everything wrong with a plan, as lines (empty = "Plan OK").
 * @param {Partial<Plan> & { maxMinutes?: number, daily?: Record<string, any> }} plan
 * @param {Map<string, Workout>} library every workout id the plan may use (library, coach and the rider's own)
 * @param {Workout[]} [coachWorkouts] the coach's own workouts (coach/workouts.json), checked to flatten
 * @returns {string[]}
 */
export function checkPlan(plan, library, coachWorkouts = []) {
  const errs = [];
  const days = Object.entries(plan.days || {});
  for (const [k, v] of days) {
    errs.push(...dayShapeProblems(k, v));
    for (const e of dayEntries(v)) {
      if (NOT_RIDES.includes(e)) continue;
      if (!library.has(e)) errs.push(`plan ${k}: unknown workout "${e}"`);
    }
  }
  for (const w of coachWorkouts) {
    try { if (!flatten(w).length) errs.push(`workout ${w.id}: no steps`); } catch (e) { errs.push(`workout ${w.id}: ${e.message}`); }
    if (!w.id || !w.name) errs.push('a coach workout is missing id or name');
  }
  if (plan.maxMinutes) {
    for (const [k, v] of days) {
      for (const e of dayEntries(v)) {
        const w = library.get(e);
        if (w && totalDuration(w) > plan.maxMinutes * 60 + 30) errs.push(`plan ${k}: ${e} is ${Math.round(totalDuration(w) / 60)} min, over the ${plan.maxMinutes}-min cap`);
      }
    }
  }
  for (const [k, v] of Object.entries(plan.daily || {})) {
    if (!DAILY_ACTIONS.includes(v.action)) errs.push(`daily ${k}: bad action "${v.action}"`);
    if (!v.reason) errs.push(`daily ${k}: missing reason`);
  }
  return errs;
}
