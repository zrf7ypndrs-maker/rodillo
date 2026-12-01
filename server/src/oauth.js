// @ts-check
// OAuth 2.1 for the MCP server (launch session 8): a rider adds https://rodillo.app/mcp in their AI app (Claude,
// ChatGPT, Gemini or any client that follows the MCP authorization spec), signs in with the same Google login and
// approves on Rodillo's consent page. Written to the spec as published (2026-07-28 and the 2025 revisions clients
// still use), not tuned for one client:
//   - Protected Resource Metadata (RFC 9728) at /.well-known/oauth-protected-resource[/mcp], pointed at by the 401's
//     WWW-Authenticate; Authorization Server Metadata (RFC 8414) at /.well-known/oauth-authorization-server.
//   - Clients: Client ID Metadata Documents (an https client_id, fetched and kept in D1) and Dynamic Client
//     Registration (RFC 7591, kept for the clients that still use it). Public clients and client secrets both work.
//   - Authorization code with PKCE S256 only; the resource indicator (RFC 8707) binds every code and token to
//     https://rodillo.app/mcp (left out: that one, for clients that don't send it); iss in every redirect (RFC 9207).
//   - Opaque tokens, stored as SHA-256 in D1 (never KV): access 1 hour, refresh 60 days, rotated for public clients
//     (a 60 s grace for a retried refresh; a reused old one ends the connection). Revocation (RFC 7009).
// A rider's connection of one app is one grant: Settings > Account lists them and Disconnect deletes one (tokens go
// with it). Paused riders are refused at every step and every request; deleted riders lose everything (deleteRider).
import { readBody } from './data.js';
import { PAGE_HEADERS, escapeHtml } from './pages.js';

/** @typedef {import('./auth.js').Env} Env */
/** @typedef {import('./types.js').GetSession} GetSession */

export const SCOPE = 'rodillo';
export const ACCESS_TTL = 3600_000;
export const REFRESH_TTL = 60 * 86_400_000;
export const CODE_TTL = 5 * 60_000;
export const TICKET_TTL = 10 * 60_000;
/** A refresh token swapped less than this long ago may be sent again (a client retrying a lost answer). */
export const REFRESH_GRACE = 60_000;
/** Registrations per day, all clients together (DCR is unauthenticated: a bound on what anyone can write). */
export const DCR_PER_DAY = 300;
/** A Client ID Metadata Document is read again after a day. */
export const CIMD_TTL = 86_400_000;

/** @param {Env} env */
export const issuerOf = (env) => new URL(env.BETTER_AUTH_URL).origin;
/** The MCP server's canonical URI (the resource every token is for). @param {Env} env */
export const resourceOf = (env) => `${issuerOf(env)}/mcp`;
/** @param {Env} env */
export const prmUrl = (env) => `${issuerOf(env)}/.well-known/oauth-protected-resource/mcp`;

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', pragma: 'no-cache' };
/** Anyone may read the metadata and call the token endpoints from a browser-based client: no cookies are involved. */
export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-method, mcp-name',
  'access-control-expose-headers': 'www-authenticate, mcp-protocol-version',
  'access-control-max-age': '86400',
};
/** @param {unknown} body @param {number} [status] @param {Record<string, string>} [extra] */
const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...CORS, ...extra } });
/** An OAuth error answer (RFC 6749 5.2). @param {string} error @param {string} description @param {number} [status] */
const oauthError = (error, description, status = 400) => json({ error, error_description: description }, status);

// ------------------------------------------------------------------------------------------------------ crypto

const enc = new TextEncoder();
/** base64url of bytes. @param {ArrayBuffer | Uint8Array} b */
export function b64url(b) {
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = '';
  for (const x of u) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** SHA-256 hex of a string. @param {string} s */
export async function sha256hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
}
/** A random token with a readable prefix (rda_ access, rdr_ refresh, rdk_ code, rdc_ client, rds_ secret). @param {string} prefix */
export function randomToken(prefix, bytes = 32) {
  return `${prefix}${b64url(crypto.getRandomValues(new Uint8Array(bytes)))}`;
}
/** PKCE S256: base64url(SHA-256(verifier)). @param {string} verifier */
export async function s256(verifier) {
  return b64url(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
}
/** Equal strings in constant time (for secrets). @param {string} a @param {string} b */
function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
/** HMAC-SHA256 of text with a key derived from the auth secret, base64url. @param {string} secret @param {string} text */
async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(`rodillo-oauth-consent:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

// ------------------------------------------------------------------------------------------------- pure checks

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Why a redirect URI can't be registered, or null: https, or http on a loopback address (native apps), absolute, no
 * fragment, no credentials (MCP spec: redirect URIs are localhost or HTTPS). Pure.
 * @param {unknown} uri
 */
export function badRedirect(uri) {
  if (typeof uri !== 'string' || !uri || uri.length > 500) return 'a redirect URI is an absolute URL up to 500 characters';
  let u;
  try { u = new URL(uri); } catch { return `not a URL: ${uri}`; }
  if (u.hash || uri.includes('#')) return `no fragment allowed: ${uri}`;
  if (u.username || u.password) return `no credentials allowed: ${uri}`;
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && LOOPBACK.has(u.hostname)) return null;
  return `redirect URIs must be https, or http on localhost / 127.0.0.1: ${uri}`;
}

/**
 * Whether a redirect URI sent with a request is one the client registered: exactly, or for http loopback ones the
 * same apart from the port (RFC 8252 7.3; native clients such as Claude Code pick a port per run). Pure.
 * @param {string} uri @param {string[]} registered
 */
export function redirectAllowed(uri, registered) {
  if (typeof uri !== 'string' || badRedirect(uri)) return false;
  if (registered.includes(uri)) return true;
  const u = new URL(uri);
  if (u.protocol !== 'http:' || !LOOPBACK.has(u.hostname)) return false;
  return registered.some((r) => {
    try {
      const x = new URL(r);
      return x.protocol === 'http:' && x.hostname === u.hostname && x.pathname === u.pathname && x.search === u.search;
    } catch { return false; }
  });
}

/** Only loopback redirect URIs: the consent page warns (any program on the computer could be it). @param {string[]} uris */
export const loopbackOnly = (uris) => uris.length > 0 && uris.every((r) => { try { return LOOPBACK.has(new URL(r).hostname); } catch { return false; } });

/**
 * The resource an authorization or token request names, as this server's canonical one, or null when it names
 * another. Left out means this one (some clients don't send it yet). Scheme and host compare case-insensitively, a
 * trailing slash is ignored. Pure.
 * @param {string | null | undefined} sent @param {string} canonical
 */
export function resourceFor(sent, canonical) {
  if (sent == null || sent === '') return canonical;
  let u;
  try { u = new URL(sent); } catch { return null; }
  if (u.hash || u.search) return null;
  const norm = `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`.toLowerCase();
  return norm === canonical.toLowerCase() ? canonical : null;
}

/** The scope a grant gets: Rodillo's one scope, plus offline_access when asked. Unknown scopes are left out (RFC 6749 3.3). @param {string | null} asked */
export const grantedScope = (asked) => [SCOPE, ...(/(^|\s)offline_access(\s|$)/.test(asked || '') ? ['offline_access'] : [])].join(' ');

const CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/**
 * Checks an authorization request's own parameters (the client and redirect URI are checked first, by the caller).
 * Returns the error to send back to the client's redirect URI, or the request as it will be approved. Pure.
 * @param {URLSearchParams} q @param {string} canonical
 */
export function checkAuthorize(q, canonical) {
  if (q.get('response_type') !== 'code') return { error: 'unsupported_response_type', description: 'response_type must be code' };
  const challenge = q.get('code_challenge') || '';
  if (!CHALLENGE.test(challenge)) return { error: 'invalid_request', description: 'PKCE is required: code_challenge (43 to 128 characters, base64url)' };
  if (q.get('code_challenge_method') !== 'S256') return { error: 'invalid_request', description: 'code_challenge_method must be S256' };
  const resource = resourceFor(q.get('resource'), canonical);
  if (!resource) return { error: 'invalid_target', description: `resource must be ${canonical}` };
  return { ok: { challenge, resource, scope: grantedScope(q.get('scope')), state: q.get('state') } };
}

/**
 * The URL the browser goes back to: the client's redirect URI with the code (or error), state and iss. Pure.
 * @param {string} redirect @param {Record<string, string | null | undefined>} params
 */
export function backTo(redirect, params) {
  const u = new URL(redirect);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
}

/**
 * A client registration (RFC 7591) checked and made ready to store, or the error. Pure.
 * @param {any} b the registration request
 */
export function checkRegistration(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'invalid_client_metadata', description: 'a JSON object of client metadata' };
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10) return { error: 'invalid_redirect_uri', description: 'redirect_uris: 1 to 10 URIs' };
  for (const u of uris) { const why = badRedirect(u); if (why) return { error: 'invalid_redirect_uri', description: why }; }
  const method = b.token_endpoint_auth_method ?? 'client_secret_basic'; // RFC 7591's default
  if (!['none', 'client_secret_basic', 'client_secret_post'].includes(method)) return { error: 'invalid_client_metadata', description: 'token_endpoint_auth_method: none, client_secret_basic or client_secret_post' };
  const grants = b.grant_types ?? ['authorization_code'];
  if (!Array.isArray(grants) || !grants.includes('authorization_code') || grants.some((g) => !['authorization_code', 'refresh_token'].includes(g))) return { error: 'invalid_client_metadata', description: 'grant_types: authorization_code, and refresh_token if wanted' };
  const types = b.response_types ?? ['code'];
  if (!Array.isArray(types) || types.some((t) => t !== 'code')) return { error: 'invalid_client_metadata', description: 'response_types: code' };
  const name = typeof b.client_name === 'string' && b.client_name.trim() ? b.client_name.trim().slice(0, 100) : null;
  const uri = typeof b.client_uri === 'string' && /^https:\/\//.test(b.client_uri) ? b.client_uri.slice(0, 300) : null;
  return { ok: { redirectUris: /** @type {string[]} */ (uris), method, grants, name, uri } };
}

/**
 * A Client ID Metadata Document checked against the URL it came from, or the error. Pure.
 * @param {any} doc @param {string} url
 */
export function checkCimd(doc, url) {
  if (!doc || typeof doc !== 'object') return 'the client metadata document is not a JSON object';
  if (doc.client_id !== url) return 'client_id in the document must be the document URL exactly';
  if (typeof doc.client_name !== 'string' || !doc.client_name.trim()) return 'client_name is required';
  if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length || doc.redirect_uris.length > 20) return 'redirect_uris: 1 to 20 URIs';
  for (const u of doc.redirect_uris) { const why = badRedirect(u); if (why) return why; }
  const method = doc.token_endpoint_auth_method ?? 'none';
  if (method !== 'none') return 'only public clients (token_endpoint_auth_method none) can use a client metadata document here';
  return null;
}

/** An https client_id that is a metadata document URL (a path, no fragment or credentials, a DNS name). Pure. @param {string} id */
export function isCimdId(id) {
  if (typeof id !== 'string' || !id.startsWith('https://') || id.length > 300) return false;
  try {
    const u = new URL(id);
    return u.protocol === 'https:' && u.pathname.length > 1 && !u.hash && !u.username && !u.password && !u.port
      && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) && !/^localhost$/i.test(u.hostname);
  } catch { return false; }
}

/** The authorization server's metadata (RFC 8414). @param {Env} env */
export function asMetadata(env) {
  const iss = issuerOf(env);
  return {
    issuer: iss,
    authorization_endpoint: `${iss}/oauth/authorize`,
    token_endpoint: `${iss}/oauth/token`,
    registration_endpoint: `${iss}/oauth/register`,
    revocation_endpoint: `${iss}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    scopes_supported: [SCOPE, 'offline_access'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${iss}/`,
  };
}

/** The MCP server's protected resource metadata (RFC 9728). @param {Env} env */
export function prMetadata(env) {
  return {
    resource: resourceOf(env),
    authorization_servers: [issuerOf(env)],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Rodillo',
    resource_documentation: `${issuerOf(env)}/`,
  };
}

/** The 401 an MCP request without a good token gets. @param {Env} env @param {string} [error] */
export function challenge(env, error) {
  const parts = [`resource_metadata="${prmUrl(env)}"`, `scope="${SCOPE}"`];
  if (error) parts.push(`error="${error}"`, `error_description="${error === 'invalid_token' ? 'The access token is missing, expired, revoked or not for this server' : error}"`);
  return `Bearer ${parts.join(', ')}`;
}

// ------------------------------------------------------------------------------------------------------ clients

/**
 * @typedef {object} Client
 * @property {string} id
 * @property {'dcr' | 'cimd'} kind
 * @property {string} name
 * @property {string[]} redirectUris
 * @property {'none' | 'client_secret_basic' | 'client_secret_post'} authMethod
 * @property {string | null} secretHash
 * @property {string | null} uri
 */

/** @param {Record<string, any>} r @returns {Client} */
const toClient = (r) => ({
  id: String(r.id), kind: r.kind, name: String(r.name), redirectUris: JSON.parse(String(r.redirect_uris)),
  authMethod: r.auth_method, secretHash: r.secret_hash ?? null, uri: r.uri ?? null,
});

/**
 * Fetches a Client ID Metadata Document: https only, no redirects followed, 5 s, 16 KB. Workers can't reach private
 * networks; isCimdId() also refuses IP literals and localhost.
 * @param {string} url
 */
async function fetchCimd(url) {
  const res = await fetch(url, { redirect: 'manual', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
  if (res.status !== 200) throw new Error(`the client metadata document answered ${res.status}`);
  const text = await res.text();
  if (text.length > 16_384) throw new Error('the client metadata document is over 16 KB');
  return JSON.parse(text);
}

/**
 * A client by id: a registered one from D1, or a Client ID Metadata Document (from D1 if read in the last day, else
 * fetched now and kept). Null with the reason when there's no such client.
 * @param {Env} env @param {string | null} id @param {number} now
 * @returns {Promise<{ client: Client } | { error: string }>}
 */
export async function findClient(env, id, now) {
  if (!id) return { error: 'client_id is required' };
  const row = await env.DB.prepare('SELECT * FROM oauth_clients WHERE id = ?1').bind(id).first();
  if (row && (row.kind === 'dcr' || now - Number(row.fetched_at || 0) < CIMD_TTL)) return { client: toClient(row) };
  if (!isCimdId(id)) return { error: 'unknown client_id: register first (registration_endpoint) or use a client metadata document URL' };
  let doc;
  try { doc = await fetchCimd(id); } catch (e) {
    if (row) return { client: toClient(row) }; // last good copy while the document is briefly unreachable
    return { error: `couldn't read the client metadata document: ${/** @type {Error} */ (e).message}` };
  }
  const why = checkCimd(doc, id);
  if (why) return { error: why };
  const c = { id, kind: /** @type {'cimd'} */ ('cimd'), name: doc.client_name.trim().slice(0, 100), redirectUris: doc.redirect_uris, authMethod: /** @type {'none'} */ ('none'), secretHash: null, uri: typeof doc.client_uri === 'string' ? doc.client_uri.slice(0, 300) : null };
  await env.DB.prepare(`INSERT INTO oauth_clients (id, kind, name, redirect_uris, auth_method, secret_hash, uri, created_at, fetched_at)
    VALUES (?1, 'cimd', ?2, ?3, 'none', NULL, ?4, ?5, ?5)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, uri = excluded.uri, fetched_at = excluded.fetched_at`)
    .bind(id, c.name, JSON.stringify(c.redirectUris), c.uri, now).run();
  return { client: c };
}

/**
 * The client a token or revocation request authenticates as: client_secret_basic, client_secret_post or none
 * (client_id only), as the client registered. Null when it doesn't check out.
 * @param {Env} env @param {Request} req @param {URLSearchParams} form @param {number} now
 */
async function authClient(env, req, form, now) {
  let id = form.get('client_id'), secret = form.get('client_secret'), via = secret ? 'client_secret_post' : 'none';
  const basic = req.headers.get('authorization');
  if (basic?.startsWith('Basic ')) {
    try {
      const [u, p] = atob(basic.slice(6)).split(':');
      id = decodeURIComponent(u); secret = decodeURIComponent(p ?? ''); via = 'client_secret_basic';
    } catch { return null; }
  }
  const found = await findClient(env, id, now);
  if (!('client' in found)) return null;
  const c = found.client;
  if (c.authMethod === 'none') return via === 'none' || !secret ? c : null;
  if (!secret || !c.secretHash) return null;
  return same(await sha256hex(secret), c.secretHash) ? c : null;
}

/** POST /oauth/register (RFC 7591). @param {Request} req @param {Env} env @param {number} now */
async function register(req, env, now) {
  const text = await readBody(req, 16_384);
  if (text == null) return oauthError('invalid_client_metadata', 'the registration is over 16 KB');
  let b;
  try { b = JSON.parse(text); } catch { b = null; }
  const r = checkRegistration(b);
  if (!r.ok) return oauthError(r.error, r.description);
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_clients WHERE kind = \'dcr\' AND created_at > ?1').bind(now - 86_400_000).first();
  if (Number(recent?.n) >= DCR_PER_DAY) return oauthError('temporarily_unavailable', 'too many registrations today, try again tomorrow', 429);
  const id = randomToken('rdc_', 18);
  const secret = r.ok.method === 'none' ? null : randomToken('rds_');
  await env.DB.batch([
    // registrations nobody ever connected with go after 30 days
    env.DB.prepare('DELETE FROM oauth_clients WHERE kind = \'dcr\' AND created_at < ?1 AND id NOT IN (SELECT client_id FROM oauth_grants)').bind(now - 30 * 86_400_000),
    env.DB.prepare('INSERT INTO oauth_clients (id, kind, name, redirect_uris, auth_method, secret_hash, uri, created_at) VALUES (?1, \'dcr\', ?2, ?3, ?4, ?5, ?6, ?7)')
      .bind(id, r.ok.name || 'An AI app', JSON.stringify(r.ok.redirectUris), r.ok.method, secret ? await sha256hex(secret) : null, r.ok.uri, now),
  ]);
  return json({
    client_id: id, client_id_issued_at: Math.floor(now / 1000), ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: r.ok.name || 'An AI app', redirect_uris: r.ok.redirectUris, grant_types: r.ok.grants, response_types: ['code'],
    token_endpoint_auth_method: r.ok.method, ...(r.ok.uri ? { client_uri: r.ok.uri } : {}),
  }, 201);
}

// ---------------------------------------------------------------------------------------- authorize and consent

/**
 * @typedef {object} Ticket What the consent page carries back when the rider approves (signed, 10 minutes).
 * @property {string} u user id
 * @property {string} c client id
 * @property {string} r redirect URI
 * @property {string} ch PKCE challenge
 * @property {string} sc scope
 * @property {string} rs resource
 * @property {string | null} st state
 * @property {number} x expires (ms)
 */

/** @param {Env} env @param {Ticket} t */
async function sealTicket(env, t) {
  const body = b64url(enc.encode(JSON.stringify(t)));
  return `${body}.${await hmac(env.BETTER_AUTH_SECRET, body)}`;
}
/** @param {Env} env @param {unknown} s @returns {Promise<Ticket | null>} */
async function openTicket(env, s) {
  if (typeof s !== 'string' || s.length > 4096) return null;
  const [body, sig] = s.split('.');
  if (!body || !sig || !same(await hmac(env.BETTER_AUTH_SECRET, body), sig)) return null;
  try { return JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/'))); } catch { return null; }
}

/** The page shell for /oauth/authorize, in the Rodillo look. @param {string} body @param {string} [script] */
function page(body, script = '') {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="robots" content="noindex">
  <meta name="theme-color" content="#eceeeb" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#050606" media="(prefers-color-scheme: dark)">
  <title>Connect to Rodillo</title>
  <link rel="icon" href="/icons/favicon.svg" type="image/svg+xml">
  <link rel="preload" href="/fonts/archivo.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/admin.css">
</head>
<body data-page="oauth">
  <main class="narrow">
    <div class="brand"><span class="logo"></span>rodillo</div>
    ${body}
    <p class="foot"><a href="/privacy#ai">How AI assistants use your data</a></p>
  </main>
  ${script ? `<script type="module" src="${script}"></script>` : ''}
</body>
</html>`;
}
/** @param {string} html @param {number} [status] */
const html = (html, status = 200) => new Response(html, { status, headers: PAGE_HEADERS });

/** A page for a request that can't go back to the client (unknown client or redirect URI). @param {string} why */
const stopPage = (why) => html(page(`<section class="card"><h1>Can't connect</h1><p>This connection request isn't valid, so Rodillo can't send you back to the app that started it.</p><p class="detail">${escapeHtml(why)}</p></section>`), 400);

/** The host a redirect goes back to, as the consent page shows it. @param {string} uri */
const hostOf = (uri) => { try { return new URL(uri).host; } catch { return uri; } };

/**
 * The consent page: which app, what it can do, where it goes back to, Approve or Cancel. Pure.
 * @param {{ client: Client, redirect: string, email: string, ticket: string }} o
 */
export function consentPage({ client, redirect, email, ticket }) {
  const name = escapeHtml(client.name);
  const local = loopbackOnly(client.redirectUris);
  return page(`<section class="card">
      <h1>Connect ${name} to Rodillo?</h1>
      <p><b>${name}</b> will be able to read your rides and change your training plan.</p>
      <ul class="consent-list">
        <li>Read your rides, training load, plan, workouts and coach notes</li>
        <li>Change your plan, add coach workouts, set your FTP and add to your coach notes</li>
      </ul>
      <p class="detail">It acts only for you, signed in as ${escapeHtml(email)}. It goes back to <b>${escapeHtml(hostOf(redirect))}</b>.${client.kind === 'dcr' ? ' The name comes from the app itself.' : ''}</p>
      ${local ? '<p class="warn-note">This app runs on your own computer. Only approve it if you just started it yourself.</p>' : ''}
      <p class="error" id="consent-error" role="alert" hidden></p>
      <div class="consent-actions">
        <button class="ghost-wide" id="deny" type="button">Cancel</button>
        <button class="primary" id="approve" type="button">Approve</button>
      </div>
      <input type="hidden" id="ticket" value="${escapeHtml(ticket)}">
    </section>
    <p class="note">You can disconnect it any time in Rodillo, Settings &gt; Account.</p>`, '/consent.js');
}

/**
 * The sign-in step of a connection: the rider isn't signed in to Rodillo in this browser yet. Pure.
 * @param {{ client: Client, back: string }} o back: this authorize URL (path and query), where Google returns to
 */
export function connectSignInPage({ client, back }) {
  return page(`<section class="card">
      <h1>Sign in to connect ${escapeHtml(client.name)}</h1>
      <p>Use the Google account you ride Rodillo with. Then you'll see what ${escapeHtml(client.name)} can do before you approve.</p>
      <p class="error" id="consent-error" role="alert" hidden></p>
      <button class="primary" id="signin" type="button" data-back="${escapeHtml(back)}"><span>Continue with Google</span></button>
    </section>`, '/consent.js');
}

/**
 * GET /oauth/authorize: checks the client and redirect URI (problems there show a page, never a redirect), then the
 * request (problems go back to the client), then the rider: not signed in, the sign-in step; signed in, the consent page.
 * @param {Request} req @param {Env} env @param {GetSession} getSession @param {number} now
 */
async function authorize(req, env, getSession, now) {
  const url = new URL(req.url);
  const q = url.searchParams;
  const found = await findClient(env, q.get('client_id'), now);
  if (!('client' in found)) return stopPage(found.error);
  const client = found.client;
  const redirect = q.get('redirect_uri') || (client.redirectUris.length === 1 ? client.redirectUris[0] : '');
  if (!redirectAllowed(redirect, client.redirectUris)) return stopPage('redirect_uri is not one this app registered');
  const iss = issuerOf(env);
  const r = checkAuthorize(q, resourceOf(env));
  if (!r.ok) return Response.redirect(backTo(redirect, { error: r.error, error_description: r.description, state: q.get('state'), iss }), 302);
  const s = await getSession(req.headers).catch(() => null);
  if (!s?.user?.id) return html(connectSignInPage({ client, back: `${url.pathname}${url.search}` }));
  const ticket = await sealTicket(env, { u: s.user.id, c: client.id, r: redirect, ch: r.ok.challenge, sc: r.ok.scope, rs: r.ok.resource, st: r.ok.state ?? null, x: now + TICKET_TTL });
  return html(consentPage({ client, redirect, email: s.user.email, ticket }));
}

/**
 * POST /oauth/decision { ticket, approve }: from the consent page (same origin). Approve: the grant (one per rider and
 * app, kept up to date) and a single-use code; either way the answer is where the browser goes next.
 * @param {Request} req @param {Env} env @param {GetSession} getSession @param {number} now
 */
async function decision(req, env, getSession, now) {
  const origin = req.headers.get('origin');
  if (origin !== issuerOf(env) || req.headers.get('sec-fetch-site') && req.headers.get('sec-fetch-site') !== 'same-origin') return json({ error: 'cross_origin' }, 403);
  if (!/^application\/json\b/.test(req.headers.get('content-type') || '')) return json({ error: 'json_only' }, 415);
  const s = await getSession(req.headers).catch(() => null);
  if (!s?.user?.id) return json({ error: 'signed_out' }, 401);
  const text = await readBody(req, 8192);
  let b;
  try { b = JSON.parse(text ?? ''); } catch { b = null; }
  const t = await openTicket(env, b?.ticket);
  if (!t || t.u !== s.user.id || t.x < now) return json({ error: 'expired', why: 'This page is out of date. Start connecting again from your AI app.' }, 400);
  const iss = issuerOf(env);
  if (b.approve !== true) return json({ redirect: backTo(t.r, { error: 'access_denied', error_description: 'The rider cancelled', state: t.st, iss }) });
  const found = await findClient(env, t.c, now);
  if (!('client' in found)) return json({ error: 'client_gone' }, 400);
  const code = randomToken('rdk_');
  const grantId = randomToken('rdg_', 12);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO oauth_grants (id, user_id, client_id, client_name, scope, resource, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
      ON CONFLICT (user_id, client_id) DO UPDATE SET client_name = excluded.client_name, scope = excluded.scope, resource = excluded.resource`)
      .bind(grantId, t.u, t.c, found.client.name, t.sc, t.rs, now),
    env.DB.prepare('DELETE FROM oauth_codes WHERE user_id = ?1 AND expires_at < ?2').bind(t.u, now),
    env.DB.prepare('INSERT INTO oauth_codes (hash, user_id, client_id, redirect_uri, challenge, scope, resource, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)')
      .bind(await sha256hex(code), t.u, t.c, t.r, t.ch, t.sc, t.rs, now + CODE_TTL),
  ]);
  return json({ redirect: backTo(t.r, { code, state: t.st, iss }) });
}

// ------------------------------------------------------------------------------------------------------- tokens

/**
 * New tokens for a grant: an access token, and a new refresh token unless one is kept (confidential clients keep
 * theirs, its life extended). Expired rows of the grant go in the same batch.
 * @param {Env} env @param {{ grantId: string, userId: string, scope: string }} g @param {number} now @param {string | null} keepRefresh
 */
async function issue(env, g, now, keepRefresh = null) {
  const access = randomToken('rda_');
  const refresh = keepRefresh ?? randomToken('rdr_');
  const put = 'INSERT INTO oauth_tokens (hash, grant_id, user_id, kind, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)';
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?1 AND expires_at < ?2').bind(g.grantId, now),
    env.DB.prepare(put).bind(await sha256hex(access), g.grantId, g.userId, 'access', now + ACCESS_TTL),
    keepRefresh
      ? env.DB.prepare('UPDATE oauth_tokens SET expires_at = ?2 WHERE hash = ?1').bind(await sha256hex(keepRefresh), now + REFRESH_TTL)
      : env.DB.prepare(put).bind(await sha256hex(refresh), g.grantId, g.userId, 'refresh', now + REFRESH_TTL),
  ]);
  return json({ access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope: g.scope });
}

/** grant_type=authorization_code. @param {Env} env @param {Client} c @param {URLSearchParams} f @param {number} now */
async function codeGrant(env, c, f, now) {
  const code = f.get('code'), verifier = f.get('code_verifier') || '';
  if (!code) return oauthError('invalid_request', 'code is required');
  if (!VERIFIER.test(verifier)) return oauthError('invalid_grant', 'code_verifier is required (PKCE)');
  // single use: the row goes as it's read, so a second exchange finds nothing
  const row = await env.DB.prepare('DELETE FROM oauth_codes WHERE hash = ?1 RETURNING *').bind(await sha256hex(code)).first();
  if (!row || Number(row.expires_at) < now) return oauthError('invalid_grant', 'the code is unknown, used or expired');
  if (row.client_id !== c.id) return oauthError('invalid_grant', 'the code was issued to another client');
  if ((f.get('redirect_uri') || row.redirect_uri) !== row.redirect_uri) return oauthError('invalid_grant', 'redirect_uri differs from the authorization request');
  if (await s256(verifier) !== row.challenge) return oauthError('invalid_grant', 'code_verifier does not match the code_challenge');
  if (f.get('resource') && resourceFor(f.get('resource'), String(row.resource)) !== row.resource) return oauthError('invalid_target', `resource must be ${row.resource}`);
  const g = await env.DB.prepare(`SELECT g.id, g.scope, u."pausedAt" AS paused FROM oauth_grants g JOIN "user" u ON u.id = g.user_id
    WHERE g.user_id = ?1 AND g.client_id = ?2`).bind(row.user_id, c.id).first();
  if (!g || g.paused) return oauthError('invalid_grant', 'this connection is no longer allowed');
  return issue(env, { grantId: String(g.id), userId: String(row.user_id), scope: String(g.scope) }, now);
}

/** grant_type=refresh_token. @param {Env} env @param {Client} c @param {URLSearchParams} f @param {number} now */
async function refreshGrant(env, c, f, now) {
  const token = f.get('refresh_token');
  if (!token) return oauthError('invalid_request', 'refresh_token is required');
  const hash = await sha256hex(token);
  const row = await env.DB.prepare(`SELECT t.hash, t.grant_id, t.user_id, t.expires_at, t.rotated_at, g.client_id, g.scope, g.resource, u."pausedAt" AS paused
    FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN "user" u ON u.id = t.user_id WHERE t.hash = ?1 AND t.kind = 'refresh'`).bind(hash).first();
  if (!row || row.client_id !== c.id || row.paused) return oauthError('invalid_grant', 'the refresh token is unknown or revoked');
  const g = { grantId: String(row.grant_id), userId: String(row.user_id), scope: String(row.scope) };
  if (row.rotated_at != null && now - Number(row.rotated_at) > REFRESH_GRACE) {
    // a refresh token already swapped, used again later: someone may have copied it, so the connection ends (RFC 9700 4.14.2)
    await disconnectGrant(env, g.grantId);
    return oauthError('invalid_grant', 'the refresh token was already used; connect again');
  }
  if (Number(row.expires_at) < now) return oauthError('invalid_grant', 'the refresh token expired; connect again');
  if (f.get('resource') && resourceFor(f.get('resource'), String(row.resource)) !== row.resource) return oauthError('invalid_target', `resource must be ${row.resource}`);
  if (c.authMethod !== 'none') return issue(env, g, now, token); // confidential: the same refresh token, extended
  // public clients: rotated (OAuth 2.1 4.3.1); within the grace a retry gets a fresh pair of its own
  if (row.rotated_at == null) await env.DB.prepare('UPDATE oauth_tokens SET rotated_at = ?2 WHERE hash = ?1').bind(hash, now).run();
  return issue(env, g, now);
}

/** POST /oauth/token. @param {Request} req @param {Env} env @param {number} now */
async function token(req, env, now) {
  const text = await readBody(req, 8192);
  if (text == null) return oauthError('invalid_request', 'the request is too big');
  const ct = req.headers.get('content-type') || '';
  let f;
  if (/application\/json/.test(ct)) {
    try { f = new URLSearchParams(Object.entries(JSON.parse(text)).map(([k, v]) => [k, String(v)])); } catch { return oauthError('invalid_request', 'body: form-encoded (or JSON) parameters'); }
  } else f = new URLSearchParams(text);
  const c = await authClient(env, req, f, now);
  if (!c) return oauthError('invalid_client', 'client authentication failed', 401);
  const grant = f.get('grant_type');
  if (grant === 'authorization_code') return codeGrant(env, c, f, now);
  if (grant === 'refresh_token') return refreshGrant(env, c, f, now);
  return oauthError('unsupported_grant_type', 'grant_type: authorization_code or refresh_token');
}

/** POST /oauth/revoke (RFC 7009): an access token goes alone; a refresh token ends the whole connection. @param {Request} req @param {Env} env @param {number} now */
async function revoke(req, env, now) {
  const text = await readBody(req, 8192);
  const f = new URLSearchParams(text ?? '');
  const c = await authClient(env, req, f, now);
  if (!c) return oauthError('invalid_client', 'client authentication failed', 401);
  const t = f.get('token');
  if (!t) return oauthError('invalid_request', 'token is required');
  const row = await env.DB.prepare('SELECT t.kind, t.grant_id, g.client_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.hash = ?1').bind(await sha256hex(t)).first();
  if (row && row.client_id === c.id) {
    if (row.kind === 'refresh') await disconnectGrant(env, String(row.grant_id));
    else await env.DB.prepare('DELETE FROM oauth_tokens WHERE hash = ?1').bind(await sha256hex(t)).run();
  }
  return new Response(null, { status: 200, headers: { ...CORS, 'cache-control': 'no-store' } });
}

/** A grant and every token of it, gone. @param {Env} env @param {string} grantId */
async function disconnectGrant(env, grantId) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?1').bind(grantId),
    env.DB.prepare('DELETE FROM oauth_grants WHERE id = ?1').bind(grantId),
  ]);
}

// ----------------------------------------------------------------------------------- the rider's connected apps

/** The rider's connected AI apps for Settings > Account, newest first. @param {Env} env @param {string} uid */
export async function listConnections(env, uid) {
  const r = await env.DB.prepare('SELECT id, client_name, created_at, used_at FROM oauth_grants WHERE user_id = ?1 ORDER BY created_at DESC').bind(uid).all();
  return /** @type {Record<string, any>[]} */ (r.results).map((g) => ({ id: String(g.id), name: String(g.client_name), connectedAt: Number(g.created_at), usedAt: g.used_at == null ? null : Number(g.used_at) }));
}

/** Disconnect: one of the rider's own grants (another rider's id is not found). @param {Env} env @param {string} uid @param {string} id */
export async function disconnect(env, uid, id) {
  const g = await env.DB.prepare('SELECT id FROM oauth_grants WHERE id = ?1 AND user_id = ?2').bind(id, uid).first();
  if (!g) return false;
  await disconnectGrant(env, String(g.id));
  return true;
}

/**
 * The access token on an MCP request, checked: known, an access token, not expired, for this resource, its rider not
 * paused. One query. Returns the rider and the connection, or null.
 * @param {Env} env @param {Request} req @param {number} now
 * @returns {Promise<{ userId: string, grantId: string, client: string, name: string | null, email: string, usedAt: number | null } | null>}
 */
export async function bearer(env, req, now) {
  const h = req.headers.get('authorization') || '';
  const m = h.match(/^Bearer\s+([A-Za-z0-9._~+/=-]{10,200})$/);
  if (!m) return null;
  const row = await env.DB.prepare(`SELECT t.user_id, t.grant_id, t.expires_at, g.resource, g.client_name, g.used_at, u.name, u.email, u."pausedAt" AS paused
    FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN "user" u ON u.id = t.user_id WHERE t.hash = ?1 AND t.kind = 'access'`).bind(await sha256hex(m[1])).first();
  if (!row || Number(row.expires_at) < now || row.paused || row.resource !== resourceOf(env)) return null;
  return { userId: String(row.user_id), grantId: String(row.grant_id), client: String(row.client_name), name: row.name == null ? null : String(row.name), email: String(row.email), usedAt: row.used_at == null ? null : Number(row.used_at) };
}

/** Paths this module answers. */
export const OAUTH_PATH = /^\/(\.well-known\/(oauth-protected-resource(\/mcp)?|oauth-authorization-server)|oauth\/(register|authorize|decision|token|revoke))$/;

/**
 * Handles the OAuth paths.
 * @param {Request} req @param {Env} env @param {{ getSession: GetSession, now?: () => number }} deps
 */
export async function oauthApi(req, env, { getSession, now = Date.now }) {
  const path = new URL(req.url).pathname;
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const get = req.method === 'GET' || req.method === 'HEAD';
  if (path.startsWith('/.well-known/oauth-protected-resource')) return get ? json(prMetadata(env)) : json({ error: 'get_only' }, 405);
  if (path === '/.well-known/oauth-authorization-server') return get ? json(asMetadata(env)) : json({ error: 'get_only' }, 405);
  if (path === '/oauth/authorize') return get ? authorize(req, env, getSession, now()) : json({ error: 'get_only' }, 405);
  if (req.method !== 'POST') return json({ error: 'post_only' }, 405);
  if (path === '/oauth/register') return register(req, env, now());
  if (path === '/oauth/decision') return decision(req, env, getSession, now());
  if (path === '/oauth/token') return token(req, env, now());
  return revoke(req, env, now());
}
