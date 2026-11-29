// @ts-check
// rodillo-api: the Rodillo backend Worker (session 1 of the public launch: sign-in and invites).
//
// Routes
//   /api/auth/*         Better Auth (Continue with Google, sessions)
//   GET /api/invite     ?code=  -> { status, bound }  what /join shows before Google (counts failed tries)
//   GET /api/health     -> { ok: true, missing: [secret names not set yet] }
//   everything else     static files in public/ (the /join page and its font), served before the Worker runs
//
// Free plan rules: 10 ms CPU per request, no KV, D1 writes kept to what a request really changes.
import { env as startupEnv } from 'cloudflare:workers';
import { getAuth } from './auth.js';
import { attemptKey, checkInvite } from './invites.js';

/** @typedef {import('./auth.js').Env} Env */

const SECRETS = /** @type {const} */ (['BETTER_AUTH_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']);
/** @param {Partial<Env>} env */
const missingSecrets = (env) => SECRETS.filter((k) => !env[k]);

// Build Better Auth while the isolate starts: startup has its own 1 s budget and doesn't count toward a
// request's 10 ms of CPU. Measured in Node: the first request after a cold build costs ~60 ms of CPU, later
// ones 1 to 5 ms. Skipped until the secrets exist, so a first deploy without them still starts.
if (missingSecrets(/** @type {Partial<Env>} */ (startupEnv)).length === 0) {
  getAuth(/** @type {Env} */ (/** @type {unknown} */ (startupEnv))).$context.catch(() => {});
}

/** @param {unknown} body @param {number} [status] */
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

export default {
  /** @param {Request} req @param {Env} env */
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === '/api/health') return json({ ok: true, missing: missingSecrets(env) });
    if (path.startsWith('/api/') && missingSecrets(env).length) return json({ error: 'not_configured', missing: missingSecrets(env) }, 503);
    if (path.startsWith('/api/auth/')) return getAuth(env).handler(req);
    if (path === '/api/invite' && req.method === 'GET') {
      const key = await attemptKey(req.headers.get('cf-connecting-ip'), env.BETTER_AUTH_SECRET);
      const { status, bound } = await checkInvite(env.DB, { input: url.searchParams.get('code'), key });
      return json({ status, bound }, status === 'too_many' ? 429 : 200);
    }
    if (env.ASSETS && !path.startsWith('/api/')) return env.ASSETS.fetch(req);
    return json({ error: 'not_found' }, 404);
  },
};
