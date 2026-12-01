// Runs the real Worker bundle locally: wrangler's own dry-run build, Miniflare (workerd) with a local D1, R2 and
// the assets a deploy serves (the stamped app plus public/, tools/site.mjs), and a fake Google behind every outgoing fetch. No Cloudflare account, no network.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Miniflare } from 'miniflare';
import { SITE, buildSite } from '../tools/site.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const BASE = 'https://rodillo.app';
/** The Worker's workers.dev address: since launch session 7 it only sends visitors to BASE. */
export const WORKERS_DEV = 'https://rodillo-api.zrf7ypndrs.workers.dev';
const CLIENT_ID = 'test-client.apps.googleusercontent.com';
/** The Worker's vars and secrets in the tests (also used to run Better Auth in Node, test/worker.mjs). */
export const TEST_ENV = Object.freeze({
  BETTER_AUTH_URL: BASE,
  BETTER_AUTH_SECRET: 'kQ7v2Lr9xW4tZ8mN3pB6cF1hJ5sD0gYa',
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: 'test-client-secret',
});

/** The stamp the test site is built with (a deploy uses the time of the run). */
export const STAMP = '202611291200';

/** wrangler deploy --dry-run: the exact bundle a deploy would upload, after building the assets it serves. */
let siteBuilt = false;
/** wrangler.toml's run_worker_first: the paths that reach the Worker before the static files (the app's HTML). */
export function runWorkerFirst() {
  const m = fs.readFileSync(path.join(root, 'wrangler.toml'), 'utf8').match(/^run_worker_first\s*=\s*(\[.*\])\s*$/m);
  return m ? JSON.parse(m[1]) : [];
}

export function build() {
  if (!siteBuilt) buildSite(STAMP); // once per process: a second worker must not rebuild under a running one
  siteBuilt = true;
  const out = path.join(root, '.tmp', 'build');
  const r = spawnSync(path.join(root, 'node_modules', '.bin', 'wrangler'), ['deploy', '--dry-run', '--outdir', out], {
    cwd: root, encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
  });
  if (r.status !== 0) throw new Error(`wrangler build failed:\n${r.stdout}\n${r.stderr}`);
  return path.join(out, 'index.js');
}

/** The migration files as single statements, in order (what wrangler d1 migrations apply runs). */
export function migrationStatements() {
  const dir = path.join(root, 'migrations');
  return fs.readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').map((l) => l.replace(/--.*$/, '')).join('\n').split(/;\s*(?:\n|$)/))
    .map((s) => s.trim()).filter(Boolean);
}

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** Fake Google: authorization codes the test hands out map to profiles; /token answers with an id_token. */
export function fakeGoogle() {
  const codes = new Map();
  /** Other hosts the Worker may fetch (launch session 8: client metadata documents): URL -> [status, body] */
  const pages = new Map();
  let n = 0;
  return {
    /** Serve a page on the fake network. @param {string} url @param {unknown} body @param {number} [status] */
    serve(url, body, status = 200) { pages.set(url, [status, typeof body === 'string' ? body : JSON.stringify(body)]); },
    /** @param {{ sub: string, email: string, name?: string, email_verified?: boolean }} profile */
    issue(profile) {
      const code = `fake-code-${++n}`;
      codes.set(code, profile);
      return code;
    },
    /** @param {Request} req */
    async fetch(req) {
      const url = new URL(req.url);
      if (url.host === 'oauth2.googleapis.com' && url.pathname === '/token') {
        const form = new URLSearchParams(await req.text());
        const p = codes.get(form.get('code'));
        if (!p || form.get('client_id') !== CLIENT_ID && !req.headers.get('authorization')) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        codes.delete(form.get('code')); // codes are single use, like Google's
        const now = Math.floor(Date.now() / 1000);
        const idToken = `${b64url({ alg: 'RS256', typ: 'JWT', kid: 'fake' })}.${b64url({
          iss: 'https://accounts.google.com', aud: CLIENT_ID, iat: now, exp: now + 3600,
          email_verified: true, name: p.email.split('@')[0], picture: 'https://example.com/p.png', ...p,
        })}.sig`;
        return Response.json({ access_token: `at-${p.sub}`, refresh_token: `rt-${p.sub}`, id_token: idToken, expires_in: 3599, token_type: 'Bearer', scope: 'openid email profile' });
      }
      if (pages.has(req.url)) { const [status, body] = pages.get(req.url); return new Response(body, { status, headers: { 'content-type': 'application/json' } }); }
      return new Response(`fake network: no route for ${req.url}`, { status: 599 });
    },
  };
}

/** A tiny cookie jar: name -> value, from Set-Cookie headers. */
export class Jar {
  constructor() { this.c = new Map(); }
  /** @param {Response} res */
  take(res) {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      const gone = attrs.some((a) => /^\s*max-age=0/i.test(a)) || value === '';
      if (gone) this.c.delete(name); else this.c.set(name, value);
    }
    return res;
  }
  header() { return [...this.c].map(([k, v]) => `${k}=${v}`).join('; '); }
}

/** @param {{ secrets?: boolean }} [o] secrets: false starts it like a first deploy, before the secrets are added */
export async function startWorker({ secrets = true } = {}) {
  const google = fakeGoogle();
  const mf = new Miniflare({
    // Listed by hand: the bundle has dynamic imports (Better Auth's optional node:sqlite) Miniflare won't scan.
    modules: [{ type: 'ESModule', path: build() }],
    compatibilityDate: '2026-07-30',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'rodillo-test' },
    r2Buckets: { RIDES: 'rodillo-rides-test' },
    assets: { directory: SITE, binding: 'ASSETS', routerConfig: { has_user_worker: true, static_routing: { user_worker: runWorkerFirst() } }, assetConfig: { html_handling: 'auto-trailing-slash', not_found_handling: 'none' } },
    bindings: secrets ? { ...TEST_ENV } : { BETTER_AUTH_URL: BASE },
    outboundService: (req) => google.fetch(req),
  });
  await mf.ready;
  const db = await mf.getD1Database('DB');
  await db.batch(migrationStatements().map((s) => db.prepare(s)));

  /** @param {string} p a path on BASE, or a whole URL (another address) @param {RequestInit & { ip?: string, jar?: Jar }} [init] */
  async function request(p, init = {}) {
    const { ip = '203.0.113.1', jar, ...rest } = init;
    const headers = new Headers(rest.headers);
    headers.set('cf-connecting-ip', ip);
    if (jar && jar.c.size) headers.set('cookie', jar.header());
    const res = await mf.dispatchFetch(/^https?:/.test(p) ? p : `${BASE}${p}`, { ...rest, headers, redirect: 'manual' });
    if (jar) jar.take(res);
    return res;
  }

  /**
   * Step 1 of Continue with Google (what /join does). Returns Google's authorize URL or the refusal code.
   * @param {{ code?: string, jar: Jar, ip?: string }} o
   */
  async function startGoogle({ code, jar, ip }) {
    const body = { provider: 'google', callbackURL: '/?signin=done', errorCallbackURL: code ? `/join?code=${code}` : '/join' };
    if (code !== undefined) body.additionalData = { invite: code };
    const res = await request('/api/auth/sign-in/social', {
      method: 'POST', jar, ip, headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(body),
    });
    const j = await res.json();
    return res.ok ? { url: new URL(j.url) } : { refused: j.code, status: res.status, message: j.message };
  }

  /**
   * Step 2: Google sends the rider back with a code for this profile. Returns where the Worker redirects.
   * @param {{ url: URL, jar: Jar, ip?: string, profile: { sub: string, email: string, email_verified?: boolean } }} o
   */
  async function finishGoogle({ url, jar, ip, profile }) {
    const state = url.searchParams.get('state');
    const res = await request(`/api/auth/callback/google?code=${google.issue(profile)}&state=${encodeURIComponent(state)}`, { jar, ip });
    const location = res.headers.get('location') || '';
    const loc = new URL(location, BASE);
    return { status: res.status, location: loc, error: loc.searchParams.get('error') };
  }

  /** The whole round trip, then the session. */
  async function signIn({ code, profile, ip, jar = new Jar() }) {
    const start = await startGoogle({ code, jar, ip });
    if (!start.url) return { ...start, jar };
    const end = await finishGoogle({ url: start.url, jar, ip, profile });
    const session = end.error ? null : await (await request('/api/auth/get-session', { jar, ip })).json();
    return { ...end, session, jar, authorizeUrl: start.url };
  }

  return { mf, db, request, startGoogle, finishGoogle, signIn, serve: google.serve, dispose: () => mf.dispose() };
}
