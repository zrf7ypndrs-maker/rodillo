// @ts-check
// The plan check (launch session 6): what `node tools/daily.mjs <rodillo-data> --check` has always checked, as a pure
// function, so the coach tool, the starter blocks (js/starter.js) and their tests run the same rules. Moved here from
// tools/daily.mjs unchanged: every plan day resolves to a workout (or rest / strength), every coach workout flattens,
// no ride passes the plan's maxMinutes cap (30 s of slack), and every daily decision has a known action and a reason.
import { flatten, totalDuration } from './engine/workout.js';

/** @typedef {import('./types.js').Workout} Workout */
/** @typedef {import('./types.js').Plan} Plan */

/** Plan day values that aren't workouts. */
export const NOT_RIDES = ['rest', 'strength'];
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
    if (NOT_RIDES.includes(v)) continue;
    if (!library.has(v)) errs.push(`plan ${k}: unknown workout "${v}"`);
  }
  for (const w of coachWorkouts) {
    try { if (!flatten(w).length) errs.push(`workout ${w.id}: no steps`); } catch (e) { errs.push(`workout ${w.id}: ${e.message}`); }
    if (!w.id || !w.name) errs.push('a coach workout is missing id or name');
  }
  if (plan.maxMinutes) {
    for (const [k, v] of days) {
      const w = library.get(v);
      if (w && totalDuration(w) > plan.maxMinutes * 60 + 30) errs.push(`plan ${k}: ${v} is ${Math.round(totalDuration(w) / 60)} min, over the ${plan.maxMinutes}-min cap`);
    }
  }
  for (const [k, v] of Object.entries(plan.daily || {})) {
    if (!DAILY_ACTIONS.includes(v.action)) errs.push(`daily ${k}: bad action "${v.action}"`);
    if (!v.reason) errs.push(`daily ${k}: missing reason`);
  }
  return errs;
}
