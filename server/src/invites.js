// @ts-check
// Invite codes: format, lookup, the atomic claim and the failed-attempt limit.
//
// A code is 8 characters from an alphabet with no look-alikes (no 0 O 1 I L, no U), shown as K7M2-QX9P.
// 30^8 is about 6.6e11 codes; with 10 failed tries per hour per address, guessing one is out of reach.
// Codes are stored in their shown form (with the dash) and compared after normalizing what the rider typed.
//
// Times are Unix milliseconds (INTEGER), like every Rodillo table. Better Auth's own tables keep its format.

/** @typedef {'ok' | 'missing' | 'unknown' | 'used' | 'expired' | 'revoked' | 'wrong_email' | 'too_many'} InviteStatus */
/**
 * @typedef {object} InviteRow
 * @property {string} code
 * @property {string | null} email
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} expires_at
 * @property {string | null} used_by
 * @property {number | null} used_at
 * @property {number | null} revoked_at
 */

export const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_LENGTH = 8;
export const INVITE_DAYS = 14;
const DAY = 86_400_000;

/** Failed code tries allowed per address in ATTEMPT_WINDOW before every check says too_many. */
export const MAX_FAILED = 10;
export const ATTEMPT_WINDOW = 3_600_000;
/** Attempt rows older than this are deleted when a new failure is written. */
const ATTEMPT_KEEP = DAY;

/**
 * A fresh code like K7M2-QX9P (rejection sampling keeps every character equally likely).
 * @param {(n: Uint8Array) => Uint8Array} [random]
 */
export function newCode(random = (b) => crypto.getRandomValues(b)) {
  let out = '';
  const limit = 256 - (256 % ALPHABET.length);
  while (out.length < CODE_LENGTH) {
    for (const byte of random(new Uint8Array(16))) {
      if (byte < limit && out.length < CODE_LENGTH) out += ALPHABET[byte % ALPHABET.length];
    }
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/**
 * What the rider typed or pasted, in stored form: "k7m2 qx9p", "K7M2QX9P" and "K7M2-QX9P" are the same code.
 * Returns null when it can't be a code at all.
 * @param {unknown} input
 */
export function normalizeCode(input) {
  if (typeof input !== 'string') return null;
  const s = input.toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (s.length !== CODE_LENGTH || [...s].some((c) => !ALPHABET.includes(c))) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** @param {unknown} email */
export function normalizeEmail(email) {
  return typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null;
}

/**
 * Why a stored invite can't be used right now, or 'ok'. Email is checked only when one is given.
 * @param {InviteRow | null} row
 * @param {number} now
 * @param {string | null} [email] the signing-in Google address (verified), or undefined to skip the email check
 * @returns {InviteStatus}
 */
export function inviteState(row, now, email) {
  if (!row) return 'unknown';
  if (row.revoked_at != null) return 'revoked';
  if (row.used_at != null) return 'used';
  if (row.expires_at <= now) return 'expired';
  if (email !== undefined && row.email && row.email !== email) return 'wrong_email';
  return 'ok';
}

/**
 * @param {D1Database} db
 * @param {{ email?: string | null, createdBy: string, days?: number, now?: number, code?: string }} opts
 * @returns {Promise<InviteRow>}
 */
export async function createInvite(db, { email = null, createdBy, days = INVITE_DAYS, now = Date.now(), code }) {
  for (let tries = 0; tries < 5; tries++) {
    const row = {
      code: code ?? newCode(), email: normalizeEmail(email), created_by: createdBy, created_at: now,
      expires_at: now + days * DAY, used_by: null, used_at: null, revoked_at: null,
    };
    const r = await db.prepare(`INSERT INTO invites (code, email, created_by, created_at, expires_at)
      VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(code) DO NOTHING`)
      .bind(row.code, row.email, row.created_by, row.created_at, row.expires_at).run();
    if (r.meta.changes === 1) return row;
    if (code) throw new Error(`invite ${code} already exists`);
  }
  throw new Error('could not find a free invite code');
}

/** @param {D1Database} db @param {string} code */
export async function findInvite(db, code) {
  return /** @type {InviteRow | null} */ (await db.prepare('SELECT * FROM invites WHERE code = ?1').bind(code).first());
}

/**
 * Uses the invite up for one new account, in one UPDATE: of two sign-ups racing for the same code, exactly one
 * gets a row back. On a miss, reads the row once to say why.
 * @param {D1Database} db
 * @param {{ code: string, userId: string, email: string | null, now?: number }} opts email: the verified Google address, null if unverified
 * @returns {Promise<InviteStatus>}
 */
export async function claimInvite(db, { code, userId, email, now = Date.now() }) {
  const won = await db.prepare(`UPDATE invites SET used_by = ?1, used_at = ?2
    WHERE code = ?3 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?2
      AND (email IS NULL OR email = ?4)
    RETURNING code`).bind(userId, now, code, email).first();
  if (won) return 'ok';
  const state = inviteState(await findInvite(db, code), now, email);
  // An unverified Google address can't match an invite tied to an email; the row itself may look fine.
  return state === 'ok' ? 'wrong_email' : state;
}

/**
 * Attempt-limit key for a client address: a salted SHA-256, so raw IPs never sit in the database.
 * @param {string | null} ip
 * @param {string} salt
 */
export async function attemptKey(ip, salt) {
  const data = new TextEncoder().encode(`${salt}|${ip || 'unknown'}`);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return [...hash.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** @param {D1Database} db @param {string} key @param {number} [now] */
export async function tooManyFailures(db, key, now = Date.now()) {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM invite_attempts WHERE key = ?1 AND at > ?2')
    .bind(key, now - ATTEMPT_WINDOW).first();
  return Number(r?.n ?? 0) >= MAX_FAILED;
}

/** Records one failed try and drops rows older than a day (two writes, one round trip).
 * @param {D1Database} db @param {string} key @param {number} [now] */
export async function recordFailure(db, key, now = Date.now()) {
  await db.batch([
    db.prepare('INSERT INTO invite_attempts (key, at) VALUES (?1, ?2)').bind(key, now),
    db.prepare('DELETE FROM invite_attempts WHERE at < ?1').bind(now - ATTEMPT_KEEP),
  ]);
}

/**
 * The read-only check the /join page and the sign-in start make: does this code look usable (email unknown yet)?
 * Counts a failure for anything but 'ok'. A missing code is not a failure (existing riders sign in without one).
 * @param {D1Database} db
 * @param {{ input: unknown, key: string, now?: number }} opts
 * @returns {Promise<{ status: InviteStatus, code: string | null, bound: boolean }>}
 */
export async function checkInvite(db, { input, key, now = Date.now() }) {
  if (input == null || input === '') return { status: 'missing', code: null, bound: false };
  if (await tooManyFailures(db, key, now)) return { status: 'too_many', code: null, bound: false };
  const code = normalizeCode(input);
  const row = code ? await findInvite(db, code) : null;
  const status = inviteState(row, now);
  if (status !== 'ok') await recordFailure(db, key, now);
  return { status, code: status === 'ok' ? code : null, bound: status === 'ok' && !!row?.email };
}
