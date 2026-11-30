// @ts-check
// rodillo-api: the Rodillo backend Worker (public launch: sign-in and invites, admin, the data API).
//
// Routes
//   /api/auth/*         Better Auth (Continue with Google, sessions)
//   GET /api/invite     ?code=  -> { status, bound }  what /join shows before Google (counts failed tries)
//   GET /api/health     -> { ok: true, missing: [secret names not set yet] }
//   /api/admin/*        invite admin, admins only, same-origin POSTs only (src/admin.js)
//   /api/me, /api/rides*, /api/garage/*, /api/plan, /api/workouts, /api/mine, /api/notes
//                       the rider's own data, signed in only; reads GET, writes same-origin POSTs (src/data.js,
//                       server/API.md)
//   GET /admin          the admin page for an admin, a plain "not allowed" page for everyone else (src/pages.js)
//   everything else     static files, served before the Worker runs: the app (copied in at build time by
//                       tools/site.mjs, stamped) with /join and the admin scripts from public/ on top
//
// Free plan rules: 10 ms CPU per request, no KV, D1 writes kept to what a request really changes.
import { env as startupEnv } from 'cloudflare:workers';
import { getAuth } from './auth.js';
import { attemptKey, checkInvite } from './invites.js';
import { adminApi, whoIs } from './admin.js';
import { DATA_PATH, dataApi } from './data.js';
import { PAGE_HEADERS, adminPage, notAllowedPage } from './pages.js';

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

/** Better Auth's session for a request's cookies (null when signed out). @param {Env} env */
const sessionOf = (env) => (/** @type {Headers} */ headers) => getAuth(env).api.getSession({ headers });

export default {
  /** @param {Request} req @param {Env} env */
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === '/api/health') return json({ ok: true, missing: missingSecrets(env) });
    if (path.startsWith('/api/') && missingSecrets(env).length) return json({ error: 'not_configured', missing: missingSecrets(env) }, 503);
    if (path.startsWith('/api/auth/')) return getAuth(env).handler(req);
    if (path.startsWith('/api/admin/')) return adminApi(req, env, { getSession: sessionOf(env) });
    if (DATA_PATH.test(path)) return dataApi(req, env, { getSession: sessionOf(env) });
    if (path === '/admin' || path === '/admin/') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json({ error: 'get_only' }, 405);
      if (missingSecrets(env).length) return json({ error: 'not_configured', missing: missingSecrets(env) }, 503);
      const who = await whoIs(env, req, sessionOf(env));
      if (who?.role === 'admin') return new Response(adminPage(), { headers: PAGE_HEADERS });
      return new Response(notAllowedPage({ signedIn: !!who, email: who?.email }), { status: who ? 403 : 401, headers: PAGE_HEADERS });
    }
    if (path === '/api/invite' && req.method === 'GET') {
      const key = await attemptKey(req.headers.get('cf-connecting-ip'), env.BETTER_AUTH_SECRET);
      const { status, bound } = await checkInvite(env.DB, { input: url.searchParams.get('code'), key });
      return json({ status, bound }, status === 'too_many' ? 429 : 200);
    }
    if (env.ASSETS && !path.startsWith('/api/')) return env.ASSETS.fetch(req);
    return json({ error: 'not_found' }, 404);
  },
};
