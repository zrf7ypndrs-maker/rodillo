// @ts-check
// rodillo-api: the Rodillo backend Worker (public launch: sign-in and invites, admin, the data API).
//
// Routes
//   /api/auth/*         Better Auth (Continue with Google, sessions)
//   GET /api/invite     ?code=  -> { status, bound }  what /join shows before Google (counts failed tries)
//   GET /api/health     -> { ok: true, missing: [secret names not set yet] }
//   /api/admin/*        invites and riders (list, pause, resume, delete), admins only, same-origin POSTs only
//                       (src/admin.js, src/riders.js)
//   /api/me, /api/rides*, /api/garage/*, /api/plan, /api/workouts, /api/mine, /api/notes, /api/account/delete
//                       the rider's own data, signed in only; reads GET, writes same-origin POSTs (src/data.js,
//                       server/API.md)
//   GET /admin          the admin page for an admin, a plain "not allowed" page for everyone else (src/pages.js)
//   GET /, /index.html  the app's HTML for a signed-in rider, the sign-in page for everyone else (APP_PAGES: these
//                       reach the Worker first, wrangler.toml run_worker_first; one Worker request per visit)
//   /join, /privacy     public: reach the Worker first only to be sent to rodillo.app from another address (PUBLIC_PAGES)
//   /mcp                the MCP server for a rider's own AI assistant, bearer tokens only (src/mcp.js, launch session 8)
//   /.well-known/oauth-*, /oauth/*  its OAuth authorization server: metadata, registration, the consent page, tokens
//                       (src/oauth.js). /api/connections lists and disconnects connected AI apps (src/data.js)
//   everything else     static files, served before the Worker runs: the app (copied in at build time by
//                       tools/site.mjs, stamped) with /join and the admin scripts from public/ on top
//
// One address (launch session 7): rodillo.app (BETTER_AUTH_URL). A request that reaches the Worker on any other host
// (rodillo-api.zrf7ypndrs.workers.dev) gets a 307 to the same path there, so sign-in cookies live on one host.
//
// Free plan rules: 10 ms CPU per request, no KV, D1 writes kept to what a request really changes.
import { env as startupEnv } from 'cloudflare:workers';
import { PAUSED, getAuth } from './auth.js';
import { attemptKey, checkInvite } from './invites.js';
import { adminApi, whoIs } from './admin.js';
import { DATA_PATH, dataApi } from './data.js';
import { APP_PAGES, PAGE_HEADERS, adminPage, canonicalUrl, notAllowedPage, pausedPage, signInPage } from './pages.js';
import { activeSession } from './riders.js';
import { OAUTH_PATH, oauthApi } from './oauth.js';
import { mcpApi } from './mcp.js';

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

/**
 * Better Auth's session for a request's cookies: null when signed out, and null for a paused rider (launch session 6:
 * their sessions are deleted when paused, and this check covers any request in between). Every route uses it.
 * @param {Env} env
 */
const sessionOf = (env) => async (/** @type {Headers} */ headers) => activeSession(await getAuth(env).api.getSession({ headers }));

export default {
  /** @param {Request} req @param {Env} env */
  async fetch(req, env) {
    // another address (workers.dev) goes to rodillo.app, method kept; temporary (307), so a rollback isn't cached
    const canon = canonicalUrl(req.url, env.BETTER_AUTH_URL);
    if (canon) return new Response(null, { status: 307, headers: { location: canon, 'cache-control': 'no-store' } });
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === '/api/health') return json({ ok: true, missing: missingSecrets(env) });
    if (path.startsWith('/api/') && missingSecrets(env).length) return json({ error: 'not_configured', missing: missingSecrets(env) }, 503);
    if (path.startsWith('/api/auth/')) return getAuth(env).handler(req);
    // launch session 8: the MCP server and its OAuth (src/mcp.js, src/oauth.js)
    if (path === '/mcp' || path === '/mcp/') return missingSecrets(env).length ? json({ error: 'not_configured' }, 503) : mcpApi(req, env);
    if (OAUTH_PATH.test(path)) return missingSecrets(env).length ? json({ error: 'not_configured' }, 503) : oauthApi(req, env, { getSession: sessionOf(env) });
    if (path.startsWith('/api/admin/')) return adminApi(req, env, { getSession: sessionOf(env) });
    if (DATA_PATH.test(path)) return dataApi(req, env, { getSession: sessionOf(env) });
    if (path === '/admin' || path === '/admin/') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json({ error: 'get_only' }, 405);
      if (missingSecrets(env).length) return json({ error: 'not_configured', missing: missingSecrets(env) }, 503);
      const who = await whoIs(env, req, sessionOf(env));
      if (who?.role === 'admin') return new Response(adminPage(), { headers: PAGE_HEADERS });
      return new Response(notAllowedPage({ signedIn: !!who, email: who?.email }), { status: who ? 403 : 401, headers: PAGE_HEADERS });
    }
    if (APP_PAGES.includes(path)) return appPage(req, env);
    if (path === '/api/invite' && req.method === 'GET') {
      const key = await attemptKey(req.headers.get('cf-connecting-ip'), env.BETTER_AUTH_SECRET);
      const { status, bound } = await checkInvite(env.DB, { input: url.searchParams.get('code'), key });
      return json({ status, bound }, status === 'too_many' ? 429 : 200);
    }
    if (env.ASSETS && !path.startsWith('/api/')) return env.ASSETS.fetch(req);
    return json({ error: 'not_found' }, 404);
  },
};

/**
 * The root: the app for a signed-in rider (its static HTML, never kept by a shared cache), the sign-in page for
 * everyone else, including a session that was revoked or ran out. No app screens and no demo without a session.
 * @param {Request} req @param {Env} env
 */
async function appPage(req, env) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return json({ error: 'get_only' }, 405);
  if (missingSecrets(env).length) return json({ error: 'not_configured', missing: missingSecrets(env) }, 503);
  const session = await sessionOf(env)(req.headers).catch(() => null);
  if (!session?.user?.id || !env.ASSETS) {
    // a paused rider back from Google gets a plain page that says so, not the sign-in page with an error
    const paused = new URL(req.url).searchParams.get('error') === PAUSED;
    return new Response(req.method === 'HEAD' ? null : paused ? pausedPage() : signInPage(), { headers: PAGE_HEADERS });
  }
  const res = await env.ASSETS.fetch(req);
  const out = new Response(res.body, res);
  out.headers.set('cache-control', 'private, no-cache');
  out.headers.append('vary', 'cookie');
  return out;
}
