// @ts-check
// Riders' accounts (launch session 6): delete an account and everything in it (the rider's own Delete my account, and
// the admin's Delete on /admin, the same routine), pause and resume a rider, and the admin's rider list.
//
// Delete: R2 first (every object under "<user id>/", listed and deleted in pages), then one D1 batch (rides, docs,
// sessions, accounts, the user; used invites keep their row with used_by cleared). If R2 fails nothing in D1 has
// changed and the rider can try again; D1's batch is all or nothing. Afterwards the Google account is unknown to
// Better Auth, so signing in again needs a new invite.
//
// Pause: "user"."pausedAt" (Unix ms, a Better Auth additional field that no endpoint can set: input false). Pausing
// sets it and ends every session at once; the session create hook refuses a paused rider (src/auth.js), and every
// request's session check treats a paused rider as signed out (activeSession), so nothing is served in between.
// Their data is untouched while paused.
//
// Every query names the user id; the admin can't pause or delete an admin account (their own included).

/** @typedef {import('./auth.js').Env} Env */
/**
 * One rider on /admin's list.
 * @typedef {object} AdminRider
 * @property {string} id
 * @property {string} name
 * @property {string} email
 * @property {'admin' | 'rider'} role
 * @property {number} joined       Unix ms
 * @property {number | null} lastActive  Unix ms: the newest of a session refresh, a ride saved, a doc written
 * @property {number} rides
 * @property {'active' | 'paused'} status
 * @property {number | null} pausedAt
 */

/** R2 objects listed per page while deleting (R2's own most). */
export const R2_PAGE = 1000;
/** Pages at most per delete (50,000 objects: about 160 years of daily rides): a bound on one request's work. */
export const R2_PAGES = 50;

/**
 * The R2 keys of this rider among the listed ones: under "<user id>/" exactly (another id that starts the same, like
 * "abc" and "abc2", is not theirs). Pure; the list is already asked for that prefix, this is the second check.
 * @param {string[]} keys @param {string} uid
 */
export function ownKeys(keys, uid) {
  if (!uid || uid.includes('/')) return [];
  const prefix = `${uid}/`;
  return keys.filter((k) => typeof k === 'string' && k.startsWith(prefix) && k.length > prefix.length);
}

/**
 * The D1 statements that remove a rider, in order (one batch). Pure: SQL and its one parameter, the user id.
 * Used invites stay as a record: used_by cleared, used_at kept.
 * @returns {string[]}
 */
export function deleteSql() {
  return [
    'UPDATE invites SET used_by = NULL WHERE used_by = ?1',
    'DELETE FROM rides WHERE user_id = ?1',
    'DELETE FROM docs WHERE user_id = ?1',
    // launch session 8: connected AI apps (tokens, codes, grants) and the tool-call count
    'DELETE FROM oauth_tokens WHERE user_id = ?1',
    'DELETE FROM oauth_codes WHERE user_id = ?1',
    'DELETE FROM oauth_grants WHERE user_id = ?1',
    'DELETE FROM mcp_usage WHERE user_id = ?1',
    'DELETE FROM session WHERE "userId" = ?1',
    'DELETE FROM account WHERE "userId" = ?1',
    'DELETE FROM "user" WHERE id = ?1',
  ];
}

/**
 * Deletes a rider and everything of theirs: R2 objects, then D1 in one batch. Returns what went.
 * @param {Env} env @param {string} uid
 * @returns {Promise<{ objects: number }>}
 */
export async function deleteRider(env, uid) {
  if (!uid || uid.includes('/')) throw new Error('bad user id');
  let objects = 0, cursor;
  for (let page = 0; page < R2_PAGES; page++) {
    const list = await env.RIDES.list({ prefix: `${uid}/`, limit: R2_PAGE, ...(cursor ? { cursor } : {}) });
    const keys = ownKeys(list.objects.map((o) => o.key), uid);
    if (keys.length) await env.RIDES.delete(keys);
    objects += keys.length;
    if (!list.truncated) break;
    cursor = /** @type {{ cursor: string }} */ (list).cursor;
  }
  await env.DB.batch(deleteSql().map((sql) => env.DB.prepare(sql).bind(uid)));
  return { objects };
}

/**
 * Why the admin may not pause or delete this account, or null. Pure.
 * @param {{ id: string, role: string } | null} target @param {string} adminId
 * @returns {{ status: number, error: string } | null}
 */
export function refuseTarget(target, adminId) {
  if (!target) return { status: 404, error: 'not_found' };
  if (target.id === adminId) return { status: 409, error: 'self' };
  if (target.role === 'admin') return { status: 409, error: 'admin_account' };
  return null;
}

/** Better Auth's dates in D1 (ISO text, or ms) as Unix ms, or null. @param {unknown} x */
export function toMs(x) {
  if (x == null || x === '') return null;
  const n = typeof x === 'number' ? x : /^\d+$/.test(String(x)) ? Number(x) : Date.parse(String(x));
  return Number.isFinite(n) ? n : null;
}

/**
 * A rider row from RIDERS_SQL as /admin shows it. Pure.
 * @param {Record<string, any>} r
 * @returns {AdminRider}
 */
export function toRider(r) {
  const seen = [toMs(r.session_at), toMs(r.ride_at), toMs(r.doc_at)].filter((x) => x != null);
  const paused = toMs(r.pausedAt);
  return {
    id: String(r.id), name: String(r.name ?? ''), email: String(r.email ?? ''), role: r.role === 'admin' ? 'admin' : 'rider',
    joined: toMs(r.createdAt) ?? 0, lastActive: seen.length ? Math.max(.../** @type {number[]} */ (seen)) : null,
    rides: Number(r.rides) || 0, status: paused ? 'paused' : 'active', pausedAt: paused,
  };
}

/** Every rider, newest first, with what the list shows. One query (a handful of riders). */
export const RIDERS_SQL = `SELECT u.id, u.name, u.email, u.role, u."createdAt", u."pausedAt",
    (SELECT MAX(s."updatedAt") FROM session s WHERE s."userId" = u.id) AS session_at,
    (SELECT MAX(r.saved_at) FROM rides r WHERE r.user_id = u.id) AS ride_at,
    (SELECT MAX(d.updated_at) FROM docs d WHERE d.user_id = u.id) AS doc_at,
    (SELECT COUNT(*) FROM rides r WHERE r.user_id = u.id) AS rides
  FROM "user" u ORDER BY u."createdAt" DESC LIMIT 500`;

/**
 * Pauses a rider: the flag, then every session ends (one batch). Their data stays.
 * @param {Env} env @param {string} uid @param {number} now
 */
export async function pauseRider(env, uid, now) {
  await env.DB.batch([
    env.DB.prepare('UPDATE "user" SET "pausedAt" = ?2 WHERE id = ?1').bind(uid, now),
    env.DB.prepare('DELETE FROM session WHERE "userId" = ?1').bind(uid),
  ]);
}

/** Lets a paused rider sign in again. @param {Env} env @param {string} uid */
export async function resumeRider(env, uid) {
  await env.DB.prepare('UPDATE "user" SET "pausedAt" = NULL WHERE id = ?1').bind(uid).run();
}

/**
 * Whether a rider is paused, read from D1 (the session create hook: one query per sign-in).
 * @param {D1Database} db @param {string} uid
 */
export async function isPaused(db, uid) {
  const r = await db.prepare('SELECT "pausedAt" AS p FROM "user" WHERE id = ?1').bind(uid).first();
  return !!r?.p;
}

/**
 * A session as the rest of the Worker sees it: null when signed out or paused. Better Auth's session user carries
 * pausedAt (an additional field), so this costs no extra query.
 * @template {{ user?: { id?: string, pausedAt?: unknown } } | null} S
 * @param {S} s
 * @returns {S | null}
 */
export function activeSession(s) {
  if (!s?.user?.id) return null;
  return s.user.pausedAt ? null : s;
}
