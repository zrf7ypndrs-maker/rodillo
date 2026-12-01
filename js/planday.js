// @ts-check
// A plan day (launch session 9): one entry (a workout id, 'rest' or 'strength'), as every plan has held since the
// start, or a list of entries when the day holds more than one session (a ride plus strength, a double day). Every
// reader goes through dayEntries(); every writer goes through dayValue() / setDay(), which write a list only when a day
// has two or more entries, so a plan with one-entry days reads the same in old code, on github.io and in the
// rodillo-data import. The rules a day must keep (at most 3 entries, rest alone, strength once) are checkPlan's
// (js/plancheck.js). Pure, no DOM: the app, the tools and the Worker all use it. Tests: test/planday.mjs.

/** @typedef {import('./types.js').PlanDay} PlanDay */
/** @typedef {import('./types.js').RideSummary} RideSummary */

/** Plan entries that aren't rides. */
export const NOT_RIDES = ['rest', 'strength'];
/** Entries a day can hold. */
export const MAX_ENTRIES = 3;

/**
 * A day's entries as a list, whichever way it is stored: nothing, '' or [] is an empty day. Anything that isn't a
 * non-empty string is left out (checkPlan reports it).
 * @param {unknown} v @returns {string[]}
 */
export function dayEntries(v) {
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x !== '');
  return typeof v === 'string' && v !== '' ? [v] : [];
}

/**
 * How a list of entries is stored: undefined for none (the day is left out), the entry itself for one, a list for
 * more. @param {string[]} entries @returns {PlanDay | undefined}
 */
export function dayValue(entries) {
  const e = dayEntries(entries);
  return !e.length ? undefined : e.length === 1 ? e[0] : e;
}

/** Writes a day's entries into `days` (in place), leaving the day out when it has none. @param {Record<string, PlanDay>} days @param {string} key @param {string[]} entries */
export function setDay(days, key, entries) {
  const v = dayValue(entries);
  if (v === undefined) delete days[key];
  else days[key] = v;
}

/** @param {string} e */
export const isRide = (e) => !NOT_RIDES.includes(e);
/** The ride entries of a day, in order. @param {unknown} v */
export const dayRides = (v) => dayEntries(v).filter(isRide);
/** Whether a day holds this entry. @param {unknown} v @param {string} id */
export const dayHas = (v, id) => dayEntries(v).includes(id);
/** Whether a day holds anything at all. @param {unknown} v */
export const dayTaken = (v) => dayEntries(v).length > 0;
/** Every entry of every day, flattened (for "the longest ride in the plan" and the like). @param {Record<string, unknown> | undefined} days */
export const allEntries = (days) => Object.values(days || {}).flatMap(dayEntries);

/**
 * The entries `before` had that `after` doesn't (as a multiset: two z2-45s down to one loses one). Empty = only
 * additions or a reorder, which never need the rider's say; anything else replaces or removes a session.
 * @param {string[]} before @param {string[]} after @returns {string[]}
 */
export function lostEntries(before, after) {
  const left = [...after];
  const lost = [];
  for (const e of before) {
    const i = left.indexOf(e);
    if (i >= 0) left.splice(i, 1); else lost.push(e);
  }
  return lost;
}

/**
 * @typedef {object} EntryMatch One planned ride and the ride that counts for it.
 * @property {string} id the planned workout id
 * @property {number} index its place in the day's entries
 * @property {RideSummary | null} ride the ride that counts for it, or null while unridden
 * @property {boolean} exact the ride used this workout (not another workout in its place)
 */

/**
 * Which ride counts for which planned ride of a day. A ride counts for the entry it matches: the same workout id
 * first, then (a structured ride in another's place, like the coach's Zone 2 swap) the next unridden ride entry of
 * the day. A free ride (no workoutId) never counts for an entry. Each ride counts once. Rides are tried in the order
 * given (the app passes newest first, as Today always has). Strength and rest never wait on a ride.
 * @param {unknown} v the plan day
 * @param {RideSummary[]} rides that day's rides (no demo rides)
 * @param {(id: string) => boolean} [known] whether a ride entry's workout exists (unknown ids are left out)
 * @returns {{ entries: string[], matches: EntryMatch[], strength: boolean, rest: boolean, done: boolean, extra: RideSummary[] }}
 */
export function matchDay(v, rides, known = () => true) {
  const entries = dayEntries(v);
  /** @type {EntryMatch[]} */
  const matches = entries.map((id, index) => ({ id, index, ride: null, exact: false })).filter((m) => isRide(m.id) && known(m.id));
  const used = new Set();
  for (const r of rides) {
    if (!r.workoutId) continue;
    const m = matches.find((x) => !x.ride && x.id === r.workoutId);
    if (m) { m.ride = r; m.exact = true; used.add(r); }
  }
  for (const r of rides) {
    if (!r.workoutId || used.has(r)) continue;
    const m = matches.find((x) => !x.ride);
    if (!m) break;
    m.ride = r; used.add(r);
  }
  return {
    entries, matches, strength: entries.includes('strength'), rest: entries.includes('rest'),
    done: matches.length > 0 && matches.every((m) => m.ride), extra: rides.filter((r) => !used.has(r)),
  };
}

/**
 * A day's part of "plan done" (the Training tab, the coach tools): every planned ride counts once, done only when a
 * ride used that very workout; another workout in its place isn't done as planned. Today's rides count only once
 * ridden. The caller leaves optional days out.
 * @param {EntryMatch[]} matches @param {boolean} isToday
 */
export function doneCounts(matches, isToday) {
  let done = 0, planned = 0;
  for (const m of matches) {
    if (isToday && !m.exact) continue; // today still open
    planned++;
    if (m.exact) done++;
  }
  return { done, planned };
}
