// @ts-check
// Starter blocks (launch session 6): a 4-week plan for a rider without a Claude coach, from library workouts only.
// Pure (tested in test/starter.mjs). The panel that asks the three questions is js/setup.js's second flow; app.js
// writes the result through the plan sync (`updatePlan`) and the coach notes (`/api/notes`).
//
// The coach defaults (claude/rodillo-friend-setup.md Part 2b) as rules:
// - a ramp test first when the FTP is unknown (never tested and still the default, or first-run's "start with a ramp
//   test"); one already planned near the start (first-run puts it on its day) is kept and counts
// - weeks 1 to 3 build: 2 hard sessions a week under about 6 h a week, up to 3 at 6 h or more, at least 48 h apart
//   (2 calendar days), the same session types each week with a small step up; Zone 2 on the other days
// - week 4 is easier: about 60% of the rides, one short opener, and a retest at the end when the block is about FTP
// - only the days the rider picked, never over their cap, never over a day already in the plan
import { totalDuration } from './engine/workout.js';
import { dkey, dayDate, addDays } from './dates.js';
import { DEFAULT_SETTINGS } from './engine/session.js';
import { isHard } from './plancheck.js';
import { dayEntries, dayHas, dayTaken, allEntries } from './planday.js';

/** @typedef {import('./types.js').Workout} Workout */
/** @typedef {import('./types.js').Plan} Plan */
/** @typedef {import('./types.js').Settings} Settings */
/**
 * @typedef {object} StarterChoices What the rider picked in the panel.
 * @property {string} block  a BLOCKS id
 * @property {number[]} days weekdays, 0 = Monday ... 6 = Sunday
 * @property {number} cap    minutes, one of CAPS
 * @property {'today' | 'monday'} start
 */
/**
 * @typedef {object} BuiltBlock
 * @property {string} id
 * @property {string} name     the plan's name, e.g. "Get fitter, 4 weeks"
 * @property {string} start    day key of the block's first day
 * @property {string} end      day key of its last day
 * @property {number[]} days
 * @property {number} cap
 * @property {Record<string, string>} entries  day key -> workout id or 'rest', only days that were free
 * @property {Record<string, string>} notes    day key -> coach note
 * @property {number} hardPerWeek
 * @property {boolean} ramp    a ramp test opens the block (or one already planned counts)
 * @property {boolean} retest  a ramp test closes it
 * @property {Record<string, import('./types.js').PlanDay>} kept  days inside the block the plan already had (day key -> what it has)
 */

export const BLOCK_WEEKS = 4;
export const CAPS = [45, 60, 90];
export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const RAMP = 'ramp-test';
export const OPENER = 'easy-45-spinups';
/** Weekly hours from which a block has 3 hard sessions a week instead of 2. */
export const HARD3_HOURS = 6;
/** Fewest days a block can be built on. */
export const MIN_DAYS = 2;

const vo2Ladder = ['vo2-4x4-108', 'vo2-5x4-110', 'vo2-6x4-110'];
const three = (id) => [id, id, id];

/**
 * The three blocks. `slots` are the hard sessions in the order a week gets them, one id per build week (the small
 * step up); a slot whose workout doesn't fit the rider's cap becomes a Zone 2 day. `retest`: the block is about FTP.
 * @type {Record<string, { name: string, line: string, retest: boolean, rolling?: boolean, slots: (cap: number) => string[][] }>}
 */
export const BLOCKS = {
  'get-fitter': {
    name: 'Get fitter', line: 'Mostly steady Zone 2, plus tempo and short intervals each week.', retest: false,
    slots: (cap) => [['vo2-4x4-108', 'vo2-4x4-108', 'vo2-5x4-110'], three('z2-tempo-60'), three(cap >= 90 ? 'sweetspot-3x12' : 'mtb-overunders-3x9')],
  },
  'ftp-builder': {
    name: 'FTP builder', line: 'VO2max and threshold intervals that step up each week, then a retest.', retest: true,
    slots: (cap) => [vo2Ladder, three(cap >= 90 ? 'sweetspot-3x12' : 'mtb-overunders-3x9'), three('vo2-30-15')],
  },
  climbing: {
    name: 'Climbing', line: 'Climb intervals in slope mode and VO2max work, then a retest.', retest: true, rolling: true,
    slots: () => [['mtb-climbs-4x6', 'mtb-climbs-3x10', 'mtb-climbs-3x10'], vo2Ladder, three('sim-low-cadence')],
  },
};

/** Day key n days after a day key. @param {string} key @param {number} n */
export const plusDays = (key, n) => dkey(addDays(dayDate(key), n));
/** Weekday of a day key, 0 = Monday. @param {string} key */
export const weekdayOf = (key) => (dayDate(key).getDay() + 6) % 7;
/** Whole days from a to b (b later = positive). @param {string} a @param {string} b */
export const daysBetween = (a, b) => Math.round((dayDate(b).getTime() - dayDate(a).getTime()) / 86_400_000);

/** The block's first day: today, or the next Monday after today (a week from today on a Monday). */
export function startDay(start, today) {
  if (start === 'today') return today;
  return plusDays(today, 7 - weekdayOf(today));
}

/** Hard sessions a week: 2 under HARD3_HOURS of riding a week, 3 at it or more. */
export function hardPerWeek(nDays, cap) { return (nDays * cap) / 60 >= HARD3_HOURS ? 3 : 2; }

/**
 * Whether the rider's FTP is known: tested (ftpSetAt), or set to something other than the default (first-run's
 * number). First-run's "start with a ramp test" keeps the default, so it counts as unknown.
 * @param {Partial<Plan> | null | undefined} plan @param {Partial<Settings>} settings
 */
export function ftpKnown(plan, settings) {
  if (plan?.ftpSetAt) return true;
  const ftp = settings?.ftp ?? plan?.ftp ?? DEFAULT_SETTINGS.ftp;
  return ftp !== DEFAULT_SETTINGS.ftp;
}

/** Whether a choice is complete enough to build. @param {Partial<StarterChoices>} c */
export function choicesDone(c) {
  return !!BLOCKS[c.block] && Array.isArray(c.days) && new Set(c.days).size >= MIN_DAYS && c.days.every((d) => d >= 0 && d <= 6)
    && CAPS.includes(c.cap) && (c.start === 'today' || c.start === 'monday');
}

/**
 * Builds the block. Pure: reads the plan, never changes it (applyBlock writes). Every ride is a library workout that
 * fits the cap; a day the plan already has is kept as it is (and its hard session counts for the 48 hours).
 * @param {StarterChoices} c
 * @param {{ plan?: Partial<Plan> | null, library: Map<string, Workout>, today: string, ftpKnown: boolean }} o
 * @returns {BuiltBlock}
 */
export function buildBlock(c, { plan, library, today, ftpKnown: known }) {
  const def = BLOCKS[c.block];
  const picked = [...new Set(c.days)].sort((a, b) => a - b);
  const start = startDay(c.start, today);
  const end = plusDays(start, BLOCK_WEEKS * 7 - 1);
  const have = plan?.days || {};
  const ftp = plan?.ftp || DEFAULT_SETTINGS.ftp;
  const fits = (id) => { const w = library.get(id); return !!w && totalDuration(w) <= c.cap * 60 + 30; };
  const hardDay = (key) => dayEntries(have[key]).some((v) => isHard(library.get(v), ftp)); // any hard session that day
  const H = hardPerWeek(picked.length, c.cap);
  const slots = def.slots(c.cap).slice(0, H);
  /** @type {Record<string, string>} */ const entries = {};
  /** @type {Record<string, string>} */ const notes = {};
  /** @type {Record<string, import('./types.js').PlanDay>} */ const kept = {};
  // a hard day just before the block counts for the 48 hours (first-run's ramp test on its own day, say)
  let lastHard = null;
  for (let k = plusDays(start, -2); k < start; k = plusDays(k, 1)) if (hardDay(k)) lastHard = k;
  // a ramp test already planned from today up to the end of week 1 is the block's opening test
  const rampPlanned = Object.entries(have).some(([k, v]) => dayHas(v, RAMP) && k >= today && k <= plusDays(start, 6));
  let needRamp = !known && !rampPlanned;
  const free = (key) => !dayTaken(have[key]) && key >= today && picked.includes(weekdayOf(key));
  const spaced = (key) => !lastHard || daysBetween(lastHard, key) >= 2;

  for (let week = 0; week < BLOCK_WEEKS; week++) {
    const keys = [];
    let hard = 0;
    for (let i = 0; i < 7; i++) {
      const key = plusDays(start, week * 7 + i);
      if (dayTaken(have[key])) { kept[key] = have[key]; if (hardDay(key)) { lastHard = key; hard++; } } else if (free(key)) keys.push(key);
    }
    if (week === BLOCK_WEEKS - 1) { lastWeek(keys, { def, entries, notes, spaced, fits }); break; }
    const todays = slots.map((s) => s[week]).filter(fits);
    const easy = [];
    let used = 0;
    for (const key of keys) {
      if (needRamp && spaced(key) && fits(RAMP)) {
        entries[key] = RAMP;
        notes[key] = 'Ramp test: easy the day before. Go until you can\'t hold it, then set your FTP from it.';
        needRamp = false; lastHard = key; hard++;
      } else if (hard < H && used < todays.length && spaced(key)) {
        entries[key] = todays[used++]; lastHard = key; hard++;
      } else easy.push(key);
    }
    easy.forEach((key, i) => { entries[key] = easyFor(c.cap, week, i, easy.length, def.rolling, fits); });
  }
  for (const [k, v] of Object.entries(entries)) if (!v) delete entries[k];
  const retest = Object.entries(entries).some(([k, v]) => v === RAMP && k >= plusDays(start, (BLOCK_WEEKS - 1) * 7));
  return {
    id: c.block, name: `${def.name}, ${BLOCK_WEEKS} weeks`, start, end, days: picked, cap: c.cap, entries, notes, hardPerWeek: H,
    ramp: !known || rampPlanned, retest, kept,
  };
}

/**
 * A Zone 2 day: the longest that fits the cap, a step up each week (45 min the first week at a 60-min cap; at 90 one
 * more long ride each week, on the last easy days), and a rolling slope ride once a week on the climbing block.
 */
function easyFor(cap, week, i, n, rolling, fits) {
  if (rolling && i === 0 && fits('sim-rolling-45')) return 'sim-rolling-45';
  let id = 'z2-45';
  if (cap >= 90) id = i >= n - (week + 1) ? 'z2-90' : 'z2-60';
  else if (cap >= 60) id = week === 0 ? 'z2-45' : 'z2-60';
  if (!fits(id)) id = ['z2-60', 'z2-45', 'easy-45-spinups'].find(fits) || '';
  return id;
}

/** Week 4: about 60% of the rides (the others rest), one short opener, the retest last when the block is about FTP. */
function lastWeek(keys, { def, entries, notes, spaced, fits }) {
  if (!keys.length) return;
  const rides = Math.max(1, Math.round(keys.length * 0.6));
  const at = new Set(rides === 1 ? [keys.at(-1)] : Array.from({ length: rides }, (_, i) => keys[Math.round((i * (keys.length - 1)) / (rides - 1))]));
  const on = keys.filter((k) => at.has(k));
  const z2 = fits('z2-45') ? 'z2-45' : '';
  const opener = fits(OPENER) ? OPENER : z2;
  const test = def.retest && spaced(on.at(-1)) && fits(RAMP);
  on.forEach((key, i) => {
    if (i === on.length - 1) entries[key] = test ? RAMP : opener; // the block ends on the test, or on the short opener
    else entries[key] = test && i === on.length - 2 ? opener : z2;
  });
  if (test) notes[on.at(-1)] = 'Retest: easy the day before. See how far your FTP moved over the block.';
  for (const k of keys) if (!at.has(k)) entries[k] = 'rest';
}

/**
 * Writes a built block into a plan (in place): its days only where the plan has none, its notes on those days, the
 * plan's name, the cap as maxMinutes when every day of the plan fits it, and what was picked as `plan.starter`.
 * Returns the day keys written. Every other key of the plan (settings, FTP, daily) stays as it is.
 * @param {Plan & Record<string, any>} plan @param {BuiltBlock} b @param {Map<string, Workout>} library @param {string} at ISO time
 */
export function applyBlock(plan, b, library, at) {
  plan.days ||= {};
  const written = [];
  for (const [k, v] of Object.entries(b.entries)) {
    if (dayTaken(plan.days[k])) continue; // never a day that already has entries
    plan.days[k] = v;
    written.push(k);
    if (b.notes[k]) (plan.notes ||= {})[k] = b.notes[k];
  }
  plan.name = b.name;
  const longest = Math.max(0, ...allEntries(plan.days).map((v) => library.get(v)).filter(Boolean).map((w) => totalDuration(w)));
  if (longest <= b.cap * 60 + 30) plan.maxMinutes = b.cap;
  else delete plan.maxMinutes; // an older day is longer: the cap stays in the notes, not as a plan-wide limit
  plan.starter = { block: b.id, start: b.start, end: b.end, days: b.days.map((d) => WEEKDAYS[d]), maxMinutes: b.cap, at };
  return written;
}

/** "Mon Dec 7". @param {string} key */
const short = (key) => dayDate(key).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

/**
 * The block for the coach notes (coach/PROGRAM.md's shape: their rules, coach defaults, the block, a change log), so
 * a Claude coach can pick it up (launch session 9). A rider with notes already keeps them: the new block goes under
 * them and its line at the end of the change log. Pure.
 * @param {string | null | undefined} existing @param {BuiltBlock} b @param {StarterChoices} c @param {string} today
 * @param {Map<string, Workout>} library
 */
export function blockNotes(existing, b, c, today, library) {
  const days = b.days.map((d) => WEEKDAYS[d]).join(', ');
  const name = (id) => (id === 'rest' ? 'rest' : `${library.get(id)?.name || id} (${id})`);
  const rules = [
    `- Rides on: ${days} (picked in the app on ${today}).`,
    `- Longest weekday ride: ${b.cap} min (the block keeps every ride within it).`,
    `- Start: ${c.start === 'today' ? 'today' : 'next Monday'}, ${b.start}.`,
  ];
  const defaults = [
    b.ramp ? '- Ramp test first: the FTP isn\'t tested yet, and every workout is set from it.' : '- No ramp test first: the FTP was set already.',
    `- ${b.hardPerWeek} hard sessions a week, at least 48 h apart: ${b.hardPerWeek === 3 ? '6 h a week or more' : 'under about 6 h a week'}, and hard days need recovery.`,
    '- Small weekly steps: the same session types each week, a little more each week.',
    '- Week 4 easier: about 60% of the rides with one short opener, so the block ends fresh.',
    BLOCKS[b.id].retest ? '- Retest at the end: the block is about FTP.' : '- No retest: this block is about general fitness.',
  ];
  const weeks = [];
  for (let w = 0; w < BLOCK_WEEKS; w++) {
    const from = plusDays(b.start, w * 7);
    const items = Object.keys(b.entries).filter((k) => k >= from && k <= plusDays(from, 6)).sort()
      .map((k) => `${WEEKDAYS[weekdayOf(k)]} ${name(b.entries[k])}`);
    weeks.push(`- Week ${w + 1} (${short(from)})${w === BLOCK_WEEKS - 1 ? ', easier' : ''}: ${items.join('; ') || 'nothing new'}`);
  }
  const kept = Object.keys(b.kept).sort();
  if (kept.length) weeks.push(`- Kept as they were: ${kept.map((k) => `${k} ${dayEntries(b.kept[k]).map(name).join(' + ')}`).join(', ')}`);
  const block = `${BLOCKS[b.id].name} starter block, ${b.start} to ${b.end}`;
  const change = `- ${today}: ${block} picked in the app (${days}, ${b.cap} min, ${Object.keys(b.entries).length} days written, days already in the plan kept).`;
  const body = `## Their rules\n${rules.join('\n')}\n\n## Coach defaults\n${defaults.join('\n')}\n\n## The block\n${block}\n${weeks.join('\n')}\n`;
  const text = (existing || '').trimEnd();
  if (!text) return `# Training program\n\nWritten by Rodillo's starter blocks. A coach reads this first and logs every plan change below.\n\n${body}\n## Change log\n${change}\n`;
  const logAt = text.search(/^## Change log\s*$/m);
  if (logAt < 0) return `${text}\n\n# ${block}\n\n${body}\n## Change log\n${change}\n`;
  return `${text.slice(0, logAt).trimEnd()}\n\n# ${block}\n\n${body}\n${text.slice(logAt).trimEnd()}\n${change}\n`;
}
