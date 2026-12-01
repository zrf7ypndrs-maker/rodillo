// @ts-check
// The MCP tools (launch session 8): what each one reads and writes for the signed-in rider. The answers are built by
// the pure functions in src/coach.js; this file is the D1 and R2 side. Every query carries the token's user id, so a
// rider's token only ever reaches that rider's data.
//
// Writes are read-modify-write with the doc's version (the same check the app's writes go through, server/API.md):
// on a version conflict the change is applied again to the newer doc, so a change the app or another device made in
// between is kept. Every write answers with what it replaced, so the assistant can undo its own change; plan writes
// run the one plan check (checkPlan) and fail with its reason.
import { LIMITS } from './limits.js';
import {
  briefing, trainingLoad, planRange, buildLibrary, workoutInfo, rideLine, realRides, riderTz, dayIn, addDays, isDay,
  checkDays, applyDays, newProblems, checkWorkout, cleanWorkout, appendLog, ftpOf, COACH_PREFIX,
} from './coach.js';
import { dayHas, MAX_ENTRIES } from '../../js/planday.js';

/** @typedef {import('./auth.js').Env} Env */
/** @typedef {import('../../js/types.js').Workout} Workout */
/** @typedef {import('../../js/types.js').Plan} Plan */
/** @typedef {import('../../js/types.js').RideSummary} RideSummary */
/** @typedef {{ userId: string, name: string | null, email: string, client: string }} Who */
/** @typedef {{ text: string, isError?: boolean }} ToolResult */

const R = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const W = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
const DATE = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'YYYY-MM-DD, in the rider\'s time zone' };
const NONE = { type: 'object', properties: {}, additionalProperties: false };

const STEPS_HELP = 'Steps: ERG { dur: seconds, power: fraction of FTP } or a ramp { dur, from, to } or { dur, watts }; slope '
  + '{ dur or dist (metres), grade: % }; repeats { repeat: n, steps: [...] }; optional label, cadence (90, "85-95", "100+") and '
  + 'messages [{ at: seconds | -secondsBeforeEnd | "50%", text }]. Warm up and cool down inside the steps.';

/** The tool list, in a fixed order (tools/list). */
export const TOOLS = [
  {
    name: 'get_briefing', title: 'Rodillo briefing', annotations: { title: 'Rodillo briefing', ...R },
    description: 'Call this first when the conversation is about the rider\'s riding, training, plan or Rodillo (not in unrelated conversations). One compact answer: today\'s date in the rider\'s time zone; '
      + 'their rules, goal and current block from the coach notes and the latest change-log lines; today and the next 7 days of the plan '
      + '(workout, minutes, TSS, notes, optional, coach decisions); Fitness, Fatigue and Form now (the numbers Rodillo shows); this week; '
      + 'plan done in the last 4 weeks; the last 5 rides; FTP and when it was set; and whether the rider is new (then a short interview to run).',
    inputSchema: NONE,
  },
  {
    name: 'get_rides', title: 'List rides', annotations: { title: 'List rides', ...R },
    description: 'The rider\'s rides, newest first, one line each (id, name, workout, minutes, TSS, IF, NP, HR, interval compliance). Use an id with get_ride.',
    inputSchema: { type: 'object', properties: { since: { ...DATE, description: 'only rides on or after this day (YYYY-MM-DD)' }, limit: { type: 'integer', minimum: 1, maximum: 100, description: 'how many, default 20' } }, additionalProperties: false },
  },
  {
    name: 'get_ride', title: 'One ride', annotations: { title: 'One ride', ...R },
    description: 'One ride\'s summary and its intervals as ridden (target and average watts, % of target, HR, cadence). No second-by-second data.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'a ride id from get_rides, e.g. 2026-11-28T0712' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'training_load', title: 'Training load', annotations: { title: 'Training load', ...R },
    description: 'Fitness (CTL), Fatigue (ATL) and Form (TSB) today and over the last N days, weekly load (8 weeks, TSS by zone), time in zones (this week, '
      + 'last 28 days), compliance (plan done, interval scores), 90-day power curve and FTP estimates. Same numbers as Rodillo\'s Training tab.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 7, maximum: 120, description: 'days of history, default 42' } }, additionalProperties: false },
  },
  {
    name: 'list_workouts', title: 'Workouts', annotations: { title: 'Workouts', ...R },
    description: 'Workouts the plan can use, with ids, minutes, estimated TSS, ERG or slope, and whether it\'s hard: the Rodillo library, '
      + 'coach workouts (ids start with coach-) and the rider\'s own (Mine). Plan days must use these ids.',
    inputSchema: { type: 'object', properties: { source: { type: 'string', enum: ['all', 'library', 'coach', 'mine'], description: 'default all' }, tag: { type: 'string', description: 'only workouts with this tag, e.g. vo2, threshold, z2, climb, test' } }, additionalProperties: false },
  },
  {
    name: 'get_plan', title: 'Plan', annotations: { title: 'Plan', ...R },
    description: 'The plan for a date range (at most 62 days): each day\'s workout (or rest / strength), minutes, TSS, note, optional flag, coach decision and what was ridden. '
      + 'A day with several sessions (a ride plus strength, a double day) has a list of them in order.',
    inputSchema: { type: 'object', properties: { from: { ...DATE, description: 'first day, default today' }, to: { ...DATE, description: 'last day, default 13 days after from' } }, additionalProperties: false },
  },
  {
    name: 'set_days', title: 'Change plan days', annotations: { title: 'Change plan days', ...W },
    description: 'Writes plan days. Ask the rider before calling it, and log the change with log_change. A day holds 1 to 3 sessions '
      + '("rest" alone, "strength" at most once). Per day, one of: add = an entry to add to what the day has (an easy ride next to strength); '
      + 'remove = an entry to take off; workouts = the day\'s whole list; workout = the day\'s one entry (a workout id from list_workouts, "rest" '
      + 'or "strength"), or null to clear the day. Replacing or removing an entry the day has needs replace: true, only after the rider said yes; '
      + 'without it nothing is written and the answer says what the day holds. Also per day: note (null removes it), optional, decision = { action, reason }, '
      + 'the coach\'s call shown on Today (left out keeps each). The whole plan is checked (unknown ids, a ride over the rider\'s maxMinutes cap, the day rules); '
      + 'on a problem nothing is written and the reason comes back. The answer lists what each day held before: send those days back to undo.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['days'],
      properties: {
        days: {
          type: 'array', minItems: 1, maxItems: 62,
          items: {
            type: 'object', additionalProperties: false, required: ['date'],
            properties: {
              date: DATE,
              add: { type: 'string', description: 'an entry to add to the day (keeps what it has)' },
              remove: { type: 'string', description: 'an entry to take off the day (needs replace: true)' },
              workouts: { type: 'array', minItems: 1, maxItems: MAX_ENTRIES, items: { type: 'string' }, description: 'the day\'s whole list, in order' },
              workout: { type: ['string', 'null'], description: 'the day\'s one entry, or null to clear the day' },
              replace: { type: 'boolean', description: 'true when the change replaces or removes an entry the day has; ask the rider first' },
              note: { type: ['string', 'null'] }, optional: { type: 'boolean' },
              decision: { type: ['object', 'null'], properties: { action: { type: 'string', enum: ['kept', 'scaled', 'swapped', 'moved', 'rest'] }, reason: { type: 'string' } }, description: "the daily coach's call for this day, shown on Today; null removes it" },
            },
          },
        },
      },
    },
  },
  {
    name: 'add_workout', title: 'Add coach workout', annotations: { title: 'Add coach workout', ...W },
    description: 'Adds or replaces a coach workout, for a session the library lacks. Ask the rider first. The id must start with "coach-"; '
      + 'library and Mine workouts can never be replaced. The workout engine checks it before it\'s saved. '
      + STEPS_HELP + ' To undo: send back the workout it replaced, or remove: true for a new one (only if no plan day from today on uses it).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        workout: {
          type: 'object', required: ['id', 'name', 'steps'],
          properties: { id: { type: 'string', pattern: '^coach-[a-z0-9][a-z0-9-]*$' }, name: { type: 'string' }, description: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, steps: { type: 'array', items: { type: 'object' } } },
        },
        id: { type: 'string', description: 'with remove: true, the coach workout to remove' },
        remove: { type: 'boolean' },
      },
    },
  },
  {
    name: 'set_ftp', title: 'Set FTP', annotations: { title: 'Set FTP', ...W, idempotentHint: true },
    description: 'Sets the rider\'s FTP in watts, with where it came from (e.g. "ramp test 2026-11-28", "rider said"). Ask the rider first and log the change. Every ERG workout scales from it. The answer has the old value to undo.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['watts', 'source'], properties: { watts: { type: 'integer', minimum: 50, maximum: 600 }, source: { type: 'string', maxLength: 100 } } },
  },
  {
    name: 'get_notes', title: 'Coach notes', annotations: { title: 'Coach notes', ...R },
    description: 'The coach notes in full (markdown): the rider\'s rules in their words, coach defaults, the blocks, and the change log. get_briefing quotes the key parts.',
    inputSchema: NONE,
  },
  {
    name: 'log_change', title: 'Log a change', annotations: { title: 'Log a change', ...W },
    description: 'Appends one line to the change log in the coach notes; the date is added for you. Call it after every plan, workout or FTP change, saying what changed and why. '
      + 'The log is append-only: to correct a line, log another.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', maxLength: 600, description: 'what changed and why, one line' } } },
  },
];

// -------------------------------------------------------------------------------------------- reading the data

/** The workout library (public files), once per isolate: one static file the build makes (tools/site.mjs). */
let libraryCache = /** @type {Promise<Workout[]> | null} */ (null);
/** @param {Env} env */
export function publicLibrary(env) {
  if (!libraryCache) {
    libraryCache = (async () => {
      if (!env.ASSETS) return [];
      const r = await env.ASSETS.fetch(new Request(`${new URL(env.BETTER_AUTH_URL).origin}/workouts/library.json`));
      if (!r.ok) throw new Error(`library ${r.status}`);
      return /** @type {{ workouts: Workout[] }} */ (await r.json()).workouts;
    })();
    libraryCache.catch(() => { libraryCache = null; });
  }
  return libraryCache;
}

/**
 * The rider's docs in one query: plan, coach workouts, Mine, notes, each with its version.
 * @param {Env} env @param {string} uid
 */
async function docs(env, uid) {
  const r = await env.DB.prepare('SELECT name, body, version FROM docs WHERE user_id = ?1').bind(uid).all();
  /** @type {Record<string, { doc: any, version: number }>} */
  const out = {};
  for (const row of /** @type {any[]} */ (r.results)) out[row.name] = { doc: JSON.parse(row.body), version: Number(row.version) };
  return {
    plan: /** @type {Plan | null} */ (out.plan?.doc ?? null),
    coach: /** @type {Workout[]} */ (out.workouts?.doc?.workouts ?? []),
    mine: /** @type {Workout[]} */ (out.mine?.doc?.workouts ?? []),
    notes: typeof out.notes?.doc === 'string' ? out.notes.doc : '',
  };
}

/** The rider's ride summaries (the index), oldest first. @param {Env} env @param {string} uid */
async function rides(env, uid) {
  const r = await env.DB.prepare('SELECT summary FROM rides WHERE user_id = ?1 ORDER BY id').bind(uid).all();
  return /** @type {RideSummary[]} */ (/** @type {any[]} */ (r.results).map((x) => JSON.parse(x.summary)));
}

/**
 * Read-modify-write of one doc with its version, applied again on a conflict (up to 4 times): the change lands on the
 * newest doc, so nothing the app or another device wrote in between is lost.
 * @template T
 * @param {Env} env @param {string} uid @param {'plan' | 'workouts' | 'notes'} name @param {number} now
 * @param {(doc: any) => { doc: any, result: T } | { error: string }} fn
 * @returns {Promise<{ result: T } | { error: string }>}
 */
export async function update(env, uid, name, now, fn) {
  const max = name === 'notes' ? LIMITS.notesBytes : LIMITS.docBytes;
  for (let i = 0; i < 4; i++) {
    const row = await env.DB.prepare('SELECT body, version FROM docs WHERE user_id = ?1 AND name = ?2').bind(uid, name).first();
    const version = row ? Number(row.version) : 0;
    const out = fn(row ? JSON.parse(String(row.body)) : null);
    if ('error' in out) return out;
    const body = JSON.stringify(out.doc);
    if (body.length > max) return { error: `the ${name} would be over ${max} characters` };
    const done = version === 0
      ? await env.DB.prepare('INSERT INTO docs (user_id, name, body, version, updated_at) VALUES (?1, ?2, ?3, 1, ?4) ON CONFLICT (user_id, name) DO NOTHING RETURNING version').bind(uid, name, body, now).first()
      : await env.DB.prepare('UPDATE docs SET body = ?3, version = version + 1, updated_at = ?4 WHERE user_id = ?1 AND name = ?2 AND version = ?5 RETURNING version').bind(uid, name, body, now, version).first();
    if (done) return { result: out.result };
  }
  return { error: 'the plan kept changing while this was being written (the app is syncing): try again in a moment' };
}

/** A new rider's plan, as the app's starterPlan() makes it, so first-run setup still shows in the app. */
const emptyPlan = () => /** @type {Plan} */ ({ name: 'My plan', days: {}, setup: 'new' });

// ------------------------------------------------------------------------------------------------- the tools

/** @param {unknown} x */
const out = (x) => ({ text: JSON.stringify(x) });
/** @param {string} why */
const fail = (why) => ({ text: why, isError: true });

/**
 * Runs one tool for the rider. Unknown tools are the caller's (a protocol error); bad arguments come back as a tool
 * error the model can act on.
 * @param {Env} env @param {Who} who @param {string} name @param {Record<string, any>} args @param {number} now
 * @returns {Promise<ToolResult>}
 */
export async function callTool(env, who, name, args, now) {
  const uid = who.userId;
  switch (name) {
    case 'get_briefing': {
      const [d, rs, lib] = await Promise.all([docs(env, uid), rides(env, uid), publicLibrary(env)]);
      return out(briefing({ plan: d.plan, notes: d.notes, rides: rs, lib: buildLibrary(lib, d.coach, d.mine), now, name: who.name }));
    }
    case 'get_rides': {
      const rs = realRides(await rides(env, uid));
      if (args.since != null && !isDay(args.since)) return fail('since: YYYY-MM-DD');
      const limit = Math.min(Math.max(Number.isInteger(args.limit) ? args.limit : 20, 1), 100);
      const pick = rs.filter((r) => !args.since || r.id.slice(0, 10) >= args.since).reverse();
      return out({ total: pick.length, shown: Math.min(limit, pick.length), rides: pick.slice(0, limit).map(rideLine) });
    }
    case 'get_ride': return getRide(env, uid, args.id);
    case 'training_load': {
      const [d, rs, lib] = await Promise.all([docs(env, uid), rides(env, uid), publicLibrary(env)]);
      return out(trainingLoad({ plan: d.plan, rides: rs, lib: buildLibrary(lib, d.coach, d.mine), now, days: args.days }));
    }
    case 'list_workouts': {
      const [d, lib] = await Promise.all([docs(env, uid), publicLibrary(env)]);
      const all = buildLibrary(lib, d.coach, d.mine);
      const ftp = ftpOf(d.plan).ftp || 200;
      const src = args.source && args.source !== 'all' ? args.source : null;
      const list = [...all.values()].filter((e) => (!src || e.source === src) && (!args.tag || (e.w.tags || []).includes(args.tag))).map((e) => workoutInfo(e, ftp));
      return out({ count: list.length, ftp, workouts: list });
    }
    case 'get_plan': {
      const [d, rs, lib] = await Promise.all([docs(env, uid), rides(env, uid), publicLibrary(env)]);
      const today = dayIn(now, riderTz(d.plan).tz);
      const from = args.from ?? today, to = args.to ?? addDays(from, 13);
      if (!isDay(from) || !isDay(to) || to < from) return fail('from and to: YYYY-MM-DD, from on or before to');
      return out({ today, ...planRange({ plan: d.plan, rides: rs, lib: buildLibrary(lib, d.coach, d.mine), from, to }) });
    }
    case 'get_notes': {
      const d = await docs(env, uid);
      return { text: d.notes || '(No coach notes yet. Write the rider\'s rules, the block and a change log with log_change.)' };
    }
    case 'set_days': return setDays(env, uid, args, now);
    case 'add_workout': return addWorkout(env, uid, args, now);
    case 'set_ftp': return setFtp(env, uid, args, now);
    case 'log_change': return logChange(env, uid, args, now, who.client);
    default: throw new Error(`unknown tool ${name}`);
  }
}

/** get_ride: the summary and the intervals, from the ride file in R2 (only through the rider's own index row). @param {Env} env @param {string} uid @param {unknown} id */
async function getRide(env, uid, id) {
  if (typeof id !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{4}[A-Za-z0-9_-]{0,24}$/.test(id)) return fail('id: a ride id from get_rides, e.g. 2026-11-28T0712');
  const row = await env.DB.prepare('SELECT r2_key FROM rides WHERE user_id = ?1 AND id = ?2').bind(uid, id).first();
  const obj = row && await env.RIDES.get(String(row.r2_key));
  if (!obj) return fail(`no ride ${id}: get_rides lists the ids`);
  const doc = /** @type {import('../../js/types.js').RideDoc} */ (await obj.json());
  const s = doc.summary;
  const intervals = (doc.intervals || []).slice(0, 80).map((x) => ({
    label: x.label, ...(x.rep ? { rep: x.rep } : {}), kind: x.kind, sec: x.done ?? x.dur, ...(x.target ? { targetW: x.target } : {}),
    avgW: x.avgP, ...(x.pct != null ? { pct: x.pct } : {}), ...(x.avgHr ? { hr: x.avgHr } : {}), cad: x.avgCad,
  }));
  return out({
    id: s.id, line: rideLine(s), name: s.name, workoutId: s.workoutId ?? null, start: s.start, minutes: Math.round(s.durSec / 60), ftp: s.ftp,
    tss: s.tss, if: s.if, np: s.np, avgW: s.avgP, kj: s.kj, hr: { avg: s.avgHr, max: s.maxHr }, cadence: s.avgCad, decoupling: s.decoupling,
    compliance: s.compliance, bests: s.bests, zonesMin: (s.zones || []).map((z) => Math.round(z / 60)), intervals,
    ...((doc.intervals || []).length > 80 ? { intervalsNote: `first 80 of ${doc.intervals.length}` } : {}),
  });
}

/** set_days. @param {Env} env @param {string} uid @param {Record<string, any>} args @param {number} now */
async function setDays(env, uid, args, now) {
  const [d, lib0] = await Promise.all([docs(env, uid), publicLibrary(env)]);
  const lib = buildLibrary(lib0, d.coach, d.mine);
  const today = dayIn(now, riderTz(d.plan).tz);
  const why = checkDays(args.days, today);
  if (why) return fail(why);
  const r = await update(env, uid, 'plan', now, (plan) => {
    const before = plan || emptyPlan();
    const a = applyDays(before, args.days);
    if ('error' in a) return { error: a.error };
    const { plan: after, replaced } = a;
    const probs = newProblems(plan, after, lib, d.coach);
    if (probs.length) return { error: `Plan check failed, nothing was written: ${probs.join('; ')}. list_workouts gives the ids; maxMinutes is ${before.maxMinutes ?? 'not set'}.` };
    return { doc: after, result: replaced };
  });
  if ('error' in r) return fail(r.error);
  return out({
    ok: true, written: args.days.length, replaced: r.result, undo: 'set_days with "replaced" as days puts them back exactly', next: 'log the change with log_change',
  });
}

/** add_workout (or remove a coach workout). @param {Env} env @param {string} uid @param {Record<string, any>} args @param {number} now */
async function addWorkout(env, uid, args, now) {
  const [d, lib0] = await Promise.all([docs(env, uid), publicLibrary(env)]);
  const lib = buildLibrary(lib0, d.coach, d.mine);
  if (args.remove === true) {
    const id = args.id ?? args.workout?.id;
    if (typeof id !== 'string' || !id.startsWith(COACH_PREFIX) || lib.get(id)?.source !== 'coach') return fail(`${id} is not a coach workout`);
    const today = dayIn(now, riderTz(d.plan).tz);
    const used = Object.entries(d.plan?.days || {}).filter(([k, v]) => dayHas(v, id) && k >= today).map(([k]) => k);
    if (used.length) return fail(`${id} is planned on ${used.join(', ')}: change those days first`);
    const r = await update(env, uid, 'workouts', now, (doc) => {
      const list = (doc?.workouts || []).filter((w) => w.id !== id);
      return { doc: { ...(doc || { version: 1 }), workouts: list }, result: (doc?.workouts || []).find((w) => w.id === id) ?? null };
    });
    return 'error' in r ? fail(r.error) : out({ ok: true, removed: id, replaced: r.result, undo: 'add_workout with "replaced" as the workout' });
  }
  const why = checkWorkout(args.workout, lib);
  if (why) return fail(why);
  const w = cleanWorkout(args.workout);
  const r = await update(env, uid, 'workouts', now, (doc) => {
    const list = [...(doc?.workouts || [])];
    const at = list.findIndex((x) => x.id === w.id);
    const prev = at >= 0 ? list[at] : null;
    if (at >= 0) list[at] = w; else list.push(w);
    return { doc: { ...(doc || { version: 1 }), workouts: list }, result: prev };
  });
  if ('error' in r) return fail(r.error);
  return out({
    ok: true, saved: workoutInfo({ w, source: 'coach' }, ftpOf(d.plan).ftp || 200), replaced: r.result,
    undo: r.result ? 'add_workout with "replaced" as the workout' : `add_workout with { id: "${w.id}", remove: true }`, next: 'plan it with set_days, then log_change',
  });
}

/** set_ftp. @param {Env} env @param {string} uid @param {Record<string, any>} args @param {number} now */
async function setFtp(env, uid, args, now) {
  const watts = args.watts;
  if (!Number.isInteger(watts) || watts < 50 || watts > 600) return fail('watts: a whole number from 50 to 600');
  if (typeof args.source !== 'string' || !args.source.trim() || args.source.length > 100) return fail('source: where the FTP comes from, e.g. "ramp test 2026-11-28"');
  const r = await update(env, uid, 'plan', now, (plan) => {
    const p = structuredClone(plan || emptyPlan());
    const prev = ftpOf(plan);
    p.ftp = watts;
    p.ftpSetAt = new Date(now).toISOString();
    p.ftpSource = args.source.trim();
    return { doc: p, result: prev };
  });
  if ('error' in r) return fail(r.error);
  return out({ ok: true, ftp: watts, replaced: r.result, undo: r.result.ftp ? `set_ftp with watts ${r.result.ftp} and source "${r.result.source || 'undo'}"` : 'there was no FTP before', next: 'log the change with log_change' });
}

/** log_change. @param {Env} env @param {string} uid @param {Record<string, any>} args @param {number} now @param {string} client */
async function logChange(env, uid, args, now, client) {
  if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 600) return fail('text: one line, up to 600 characters');
  const d = await docs(env, uid);
  const today = dayIn(now, riderTz(d.plan).tz);
  const r = await update(env, uid, 'notes', now, (notes) => {
    const a = appendLog(typeof notes === 'string' ? notes : '', today, `${args.text.trim()} (${client})`);
    return { doc: a.notes, result: a.line };
  });
  if ('error' in r) return fail(r.error);
  return out({ ok: true, appended: r.result, replaced: null, undo: 'the log is append-only: log a correcting line if needed' });
}
