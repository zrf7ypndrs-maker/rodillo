// @ts-check
// Better Auth for Rodillo: Continue with Google only, invite-gated sign-up, everything in D1.
//
// How an invite travels through the Google round trip:
// 1. /join?code=K7M2-QX9P posts to /api/auth/sign-in/social with additionalData.invite = the code.
// 2. The before hook below checks the code (unknown, used, expired, revoked, too many tries) and, if it's good,
//    puts it in the OAuth state's serverContext. The state is sealed in a cookie, so the browser can't change it.
// 3. Google sends the rider back to /api/auth/callback/google. Better Auth reads the state again.
// 4. Only if this Google account has no Rodillo account yet, Better Auth creates the user, and the user create
//    hook claims the invite in one UPDATE (see claimInvite). No claim, no account: the rider lands back on
//    /join with ?error=invite_<why>. An existing rider never reaches step 4, so they sign in with no code.
import { betterAuth } from 'better-auth';
import { APIError, addOAuthServerContext, createAuthMiddleware, getOAuthState } from 'better-auth/api';
import { attemptKey, checkInvite, claimInvite, recordFailure, tooManyFailures } from './invites.js';
import { isPaused } from './riders.js';

/**
 * @typedef {object} Env
 * @property {D1Database} DB
 * @property {R2Bucket} RIDES
 * @property {Fetcher} [ASSETS]
 * @property {string} BETTER_AUTH_URL e.g. https://rodillo-api.zrf7ypndrs.workers.dev
 * @property {string} BETTER_AUTH_SECRET
 * @property {string} GOOGLE_CLIENT_ID
 * @property {string} GOOGLE_CLIENT_SECRET
 */

const SIGN_IN_PATH = '/sign-in/social';
const DAY_S = 86_400;

/** @param {string} status @param {string} message */
const refuse = (status, message) => new APIError('FORBIDDEN', { code: `invite_${status}`, message });

const MESSAGES = /** @type {Record<string, string>} */ ({
  missing: 'Rodillo is invite-only: a new account needs an invite code.',
  unknown: 'That invite code does not exist.',
  used: 'That invite code has already been used.',
  expired: 'That invite code has expired.',
  revoked: 'That invite code was cancelled.',
  wrong_email: 'That invite is for a different Google account.',
  too_many: 'Too many wrong codes from this network. Try again in an hour.',
});

/** What a paused rider is told; the error code Google's return carries (?error=account_paused). */
export const PAUSED = 'account_paused';

/**
 * The client address Cloudflare saw. Tests set the same header.
 * @param {{ headers?: Headers, request?: Request } | undefined} ctx
 */
function clientIp(ctx) {
  const h = ctx?.request?.headers ?? ctx?.headers;
  return h?.get('cf-connecting-ip') ?? null;
}

/**
 * The Better Auth options for one Worker environment. Kept separate from betterAuth() so tools/auth-schema.mjs
 * can generate the matching tables from the same options.
 * @param {Env} env
 * @param {{ now?: () => number }} [opts] now: a fixed clock for tests
 * @returns {import('better-auth').BetterAuthOptions}
 */
export function authOptions(env, { now = Date.now } = {}) {
  const db = env.DB;
  const salt = env.BETTER_AUTH_SECRET;
  return {
    appName: 'Rodillo',
    baseURL: env.BETTER_AUTH_URL,
    basePath: '/api/auth',
    secret: env.BETTER_AUTH_SECRET,
    database: db,
    trustedOrigins: [env.BETTER_AUTH_URL],
    telemetry: { enabled: false },
    // Better Auth's own limiter keeps counts in memory, which is per isolate on Workers. The limit that matters,
    // failed invite codes, lives in D1 (invite_attempts).
    rateLimit: { enabled: false },
    socialProviders: {
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        prompt: /** @type {const} */ ('select_account'),
      },
    },
    account: {
      // OAuth state in a sealed cookie, not a D1 row: starting a sign-in costs no database write.
      storeStateStrategy: /** @type {const} */ ('cookie'),
      // Rodillo never calls Google APIs: don't keep Google's tokens (see the account hooks below).
      updateAccountOnSignIn: false,
      accountLinking: { enabled: false },
    },
    session: {
      expiresIn: 60 * DAY_S, // riders sign in about every two months per browser
      updateAge: DAY_S, // at most one session write per rider per day
    },
    user: {
      // launch session 6: set by the admin's Pause (src/riders.js). Better Auth reads it with the session's user, so
      // every request sees it at no extra query; input: false, so no sign-in or profile update can set or clear it.
      additionalFields: {
        pausedAt: { type: /** @type {const} */ ('number'), required: false, input: false, returned: true },
      },
    },
    advanced: {
      ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== SIGN_IN_PATH) return;
        const input = /** @type {{ additionalData?: { invite?: unknown } } | undefined} */ (ctx.body)?.additionalData?.invite;
        if (input == null || input === '') return; // plain sign-in; a new account will still be refused
        const key = await attemptKey(clientIp(ctx), salt);
        const { status, code } = await checkInvite(db, { input, key, now: now() });
        if (status !== 'ok') throw refuse(status, MESSAGES[status]);
        await addOAuthServerContext({ invite: code });
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user, ctx) => {
            const state = await getOAuthState();
            const code = /** @type {string | undefined} */ (state?.serverContext?.invite);
            if (!code) throw refuse('missing', MESSAGES.missing);
            const key = await attemptKey(clientIp(ctx), salt);
            const t = now();
            if (await tooManyFailures(db, key, t)) throw refuse('too_many', MESSAGES.too_many);
            const id = crypto.randomUUID();
            const email = user.emailVerified ? String(user.email).toLowerCase() : null;
            const status = await claimInvite(db, { code, userId: id, email, now: t });
            if (status !== 'ok') {
              await recordFailure(db, key, t);
              throw refuse(status, MESSAGES[status]);
            }
            // The id the invite was claimed for is the id the account gets (Better Auth keeps a hook's id).
            return { data: { ...user, id } };
          },
        },
      },
      session: {
        create: {
          // a paused rider gets no session (launch session 6): Google sends them back with ?error=account_paused
          before: async (session) => {
            if (await isPaused(db, session.userId)) throw new APIError('FORBIDDEN', { code: PAUSED, message: 'This Rodillo account is paused.' });
          },
        },
      },
      account: {
        create: {
          before: async (account) => ({
            data: { ...account, accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null },
          }),
        },
      },
    },
  };
}

/** @type {import('better-auth').Auth | null} */
let cached = null;

/**
 * One Better Auth instance per isolate: building it costs CPU, and env (bindings and secrets) is fixed for the
 * isolate's life (a new deploy or secret starts new isolates).
 * @param {Env} env
 */
export function getAuth(env) {
  cached ??= betterAuth(authOptions(env));
  return cached;
}

export { MESSAGES };
