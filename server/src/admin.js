// @ts-check
// Admin: roles and the invite endpoints behind /admin (launch session 2).
//
// The role is a column on Better Auth's "user" row ('admin' or 'rider', migrations/0004_roles.sql). Better Auth
// doesn't know the column, so nothing a rider can call changes it. Every admin request reads it fresh from D1 for
// the session's user: demoting someone in the console takes effect on their next request.
//
// Endpoints (POST only, same origin only, JSON in and out):
//   POST /api/admin/invites          -> { invites: AdminInvite[] }   newest first, at most LIST_LIMIT
//   POST /api/admin/invites/create   { email?, days? } -> { invite: AdminInvite }
//   POST /api/admin/invites/revoke   { code } -> { invite: AdminInvite } | 409 { error: 'not_revocable', state }
//   POST /api/admin/riders           -> { riders: AdminRider[], self }   newest first (launch session 6, src/riders.js)
//   POST /api/admin/riders/pause     { id } -> { rider }   ends their sessions, refuses new ones; data untouched
//   POST /api/admin/riders/resume    { id } -> { rider }
//   POST /api/admin/riders/delete    { id, email } -> { deleted: id }   email typed as confirmation; everything goes
// Refusals: 405 method, 403 cross_origin, 415 json_only, 401 signed_out, 403 not_admin, 400 bad_request; rider actions
// 404 not_found, 409 self (the admin's own account), 409 admin_account (any admin), 400 confirm (email doesn't match).
import { INVITE_DAYS, createInvite, normalizeCode, normalizeEmail } from './invites.js';
import { RIDERS_SQL, deleteRider, pauseRider, refuseTarget, resumeRider, toRider } from './riders.js';

/** @typedef {import('./auth.js').Env} Env */
/** @typedef {import('./invites.js').InviteRow} InviteRow */
/** @typedef {'admin' | 'rider'} Role */
/** @typedef {'unused' | 'used' | 'expired' | 'revoked'} ListState */
/**
 * @typedef {object} AdminInvite
 * @property {string} code
 * @property {string} link       the /join link to send
 * @property {string | null} email
 * @property {ListState} state
 * @property {number} created_at
 * @property {number} expires_at
 * @property {number | null} used_at
 * @property {string | null} used_by_email
 * @property {string | null} used_by_name
 * @property {number | null} revoked_at
 */

export const LIST_LIMIT = 200;
export const MAX_DAYS = 30;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * What the list shows for an invite. Revoked and used are final; an unused one expires with time.
 * @param {Pick<InviteRow, 'used_at' | 'revoked_at' | 'expires_at'>} row @param {number} now
 * @returns {ListState}
 */
export function listState(row, now) {
  if (row.revoked_at != null) return 'revoked';
  if (row.used_at != null) return 'used';
  if (row.expires_at <= now) return 'expired';
  return 'unused';
}

/**
 * Only same-origin POSTs reach an admin endpoint. Browsers always send Origin on a POST; Sec-Fetch-Site, when sent,
 * must say same-origin too. A JSON content type also keeps plain HTML forms from other sites out.
 * @param {Request} req @param {string} base the Worker's own URL (BETTER_AUTH_URL)
 * @returns {{ status: number, error: string } | null} null when the request may go on
 */
export function refuseRequest(req, base) {
  if (req.method !== 'POST') return { status: 405, error: 'post_only' };
  const origin = req.headers.get('origin');
  const site = req.headers.get('sec-fetch-site');
  if (!origin || origin !== new URL(base).origin || (site && site !== 'same-origin')) return { status: 403, error: 'cross_origin' };
  if (!/^application\/json\b/i.test(req.headers.get('content-type') || '')) return { status: 415, error: 'json_only' };
  return null;
}

/**
 * The session's user and their role from D1, or null when signed out.
 * @param {Env} env @param {Request} req
 * @param {(headers: Headers) => Promise<{ user: { id: string, email: string } } | null>} getSession
 * @returns {Promise<{ id: string, email: string, role: Role } | null>}
 */
export async function whoIs(env, req, getSession) {
  const s = await getSession(req.headers).catch(() => null);
  if (!s?.user?.id) return null;
  const r = await env.DB.prepare('SELECT role FROM "user" WHERE id = ?1').bind(s.user.id).first();
  if (!r) return null;
  return { id: s.user.id, email: s.user.email, role: r.role === 'admin' ? 'admin' : 'rider' };
}

/**
 * Checks what create was sent. days: whole days from 1 to MAX_DAYS, INVITE_DAYS when left out.
 * @param {unknown} body
 * @returns {{ email: string | null, days: number } | { error: string }}
 */
export function createInput(body) {
  const b = /** @type {{ email?: unknown, days?: unknown }} */ (body && typeof body === 'object' ? body : {});
  const email = normalizeEmail(b.email);
  if (b.email != null && typeof b.email !== 'string') return { error: 'bad_email' };
  if (email && (email.length > 254 || !EMAIL.test(email))) return { error: 'bad_email' };
  const days = b.days == null || b.days === '' ? INVITE_DAYS : Number(b.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) return { error: 'bad_days' };
  return { email, days };
}

/**
 * @param {InviteRow & { used_by_email?: string | null, used_by_name?: string | null }} row
 * @param {string} base @param {number} now
 * @returns {AdminInvite}
 */
export function toAdmin(row, base, now) {
  return {
    code: row.code,
    link: `${new URL(base).origin}/join?code=${row.code}`,
    email: row.email,
    state: listState(row, now),
    created_at: row.created_at,
    expires_at: row.expires_at,
    used_at: row.used_at,
    used_by_email: row.used_by_email ?? null,
    used_by_name: row.used_by_name ?? null,
    revoked_at: row.revoked_at,
  };
}

const SELECT = `SELECT i.*, u.email AS used_by_email, u.name AS used_by_name
  FROM invites i LEFT JOIN "user" u ON u.id = i.used_by`;

/** @param {D1Database} db @param {string} code */
async function one(db, code) {
  return /** @type {any} */ (await db.prepare(`${SELECT} WHERE i.code = ?1`).bind(code).first());
}

/** @param {unknown} body @param {number} [status] */
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

/**
 * Handles /api/admin/*. The caller has already made sure the secrets exist.
 * @param {Request} req @param {Env} env
 * @param {{ getSession: Parameters<typeof whoIs>[2], now?: () => number }} deps
 */
export async function adminApi(req, env, { getSession, now = Date.now }) {
  const path = new URL(req.url).pathname;
  const routes = ['/api/admin/invites', '/api/admin/invites/create', '/api/admin/invites/revoke', ...RIDER_ROUTES];
  if (!routes.includes(path)) return json({ error: 'not_found' }, 404);
  const refused = refuseRequest(req, env.BETTER_AUTH_URL);
  if (refused) return json({ error: refused.error }, refused.status);
  const who = await whoIs(env, req, getSession);
  if (!who) return json({ error: 'signed_out' }, 401);
  if (who.role !== 'admin') return json({ error: 'not_admin' }, 403);
  const body = await req.json().catch(() => null);
  const t = now();
  const base = env.BETTER_AUTH_URL;

  if (RIDER_ROUTES.includes(path)) return riderApi(path, body, env, who.id, t);
  if (path === '/api/admin/invites') {
    const r = await env.DB.prepare(`${SELECT} ORDER BY i.created_at DESC LIMIT ?1`).bind(LIST_LIMIT).all();
    return json({ invites: r.results.map((row) => toAdmin(/** @type {any} */ (row), base, t)) });
  }
  if (path === '/api/admin/invites/create') {
    const input = createInput(body);
    if ('error' in input) return json({ error: input.error }, 400);
    const row = await createInvite(env.DB, { email: input.email, days: input.days, createdBy: who.id, now: t });
    return json({ invite: toAdmin(row, base, t) });
  }
  // revoke: only an invite nobody has used yet (an expired one can still be revoked, so the list says why it's gone)
  const code = normalizeCode(/** @type {{ code?: unknown } | null} */ (body)?.code);
  if (!code) return json({ error: 'bad_code' }, 400);
  const done = await env.DB.prepare('UPDATE invites SET revoked_at = ?1 WHERE code = ?2 AND used_at IS NULL AND revoked_at IS NULL RETURNING code')
    .bind(t, code).first();
  const row = await one(env.DB, code);
  if (!row) return json({ error: 'not_found' }, 404);
  if (!done) return json({ error: 'not_revocable', state: listState(row, t) }, 409);
  return json({ invite: toAdmin(row, base, t) });
}

const RIDER_ROUTES = ['/api/admin/riders', '/api/admin/riders/pause', '/api/admin/riders/resume', '/api/admin/riders/delete'];

/** @param {D1Database} db @param {string} id */
async function riderById(db, id) {
  const r = await db.prepare(`${RIDERS_SQL.replace(/ORDER BY[\s\S]*$/, '')} WHERE u.id = ?1`).bind(id).first();
  return r ? toRider(r) : null;
}

/**
 * The rider endpoints, after the admin check. Pause, resume and delete never touch an admin account.
 * @param {string} path @param {any} body @param {Env} env @param {string} adminId @param {number} now
 */
async function riderApi(path, body, env, adminId, now) {
  if (path === '/api/admin/riders') {
    const r = await env.DB.prepare(RIDERS_SQL).all();
    return json({ riders: r.results.map((row) => toRider(/** @type {any} */ (row))), self: adminId });
  }
  const id = typeof body?.id === 'string' && body.id.length <= 64 ? body.id : '';
  if (!id) return json({ error: 'bad_request', why: 'id: the rider' }, 400);
  const target = await riderById(env.DB, id);
  const refused = refuseTarget(target, adminId);
  if (refused) return json({ error: refused.error }, refused.status);
  if (path === '/api/admin/riders/delete') {
    // the admin types the rider's email to confirm; checked here too, so a stray request can't delete anyone
    if (normalizeEmail(body?.email) !== normalizeEmail(target.email)) return json({ error: 'confirm' }, 400);
    await deleteRider(env, id);
    return json({ deleted: id });
  }
  if (path === '/api/admin/riders/pause') await pauseRider(env, id, now);
  else await resumeRider(env, id);
  return json({ rider: await riderById(env.DB, id) });
}
