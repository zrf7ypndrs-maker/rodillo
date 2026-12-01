// @ts-check
// The MCP server at https://rodillo.app/mcp (launch session 8): Streamable HTTP, stateless, JSON answers only (no SSE,
// no sessions, no GET stream), so every request is one short Worker request on the free plan.
//
// Dual-era (MCP 2026-07-28, "Versioning: Backward Compatibility"): clients on the 2025 revisions open with
// `initialize` and are answered as those revisions say, without a session id; clients on 2026-07-28 send their
// version in each request's _meta and the MCP-Protocol-Version, Mcp-Method and Mcp-Name headers, which are checked.
// `server/discover` answers both. No other server-to-client traffic exists here.
//
// Every request needs a Rodillo access token (src/oauth.js bearer()): without one, a 401 whose WWW-Authenticate points
// at the protected resource metadata, which starts sign-in in the client. tools/call counts against the rider's 500
// calls a day (mcp_usage).
import { readBody } from './data.js';
import { CORS, bearer, challenge, issuerOf } from './oauth.js';
import { TOOLS, callTool } from './tools.js';

/** @typedef {import('./auth.js').Env} Env */

export const MODERN = '2026-07-28';
/** Older revisions served after an `initialize` (newest first). */
export const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26'];
export const SUPPORTED = [MODERN, ...LEGACY];
export const DAILY_CALLS = 500;
export const VERSION = '1.0.0';

/**
 * What every connected assistant is told (short: it sits in the rider's chat). Detail lives in the tool
 * descriptions and in get_briefing. It never assumes which assistant it is.
 */
export const INSTRUCTIONS = [
  'Rodillo is the rider\'s indoor cycling app. These tools read their rides and change their training plan: in conversations about their riding, act as their coach.',
  '1. Use these tools only when the conversation is about the rider\'s riding, training, plan, rides, fitness or Rodillo. Leave them alone in any other conversation. When it is, call get_briefing first, before answering.',
  '2. Coach from the notes it quotes. The rider\'s rules are what they told you, in their words. Coach defaults (such as 2 hard days a week, 48 h apart) are yours: never present one as their rule. Keep to their riding days, off days and time cap (maxMinutes).',
  '3. Before any write (set_days, add_workout, set_ftp), say exactly what will change and wait for the rider\'s yes. Then call log_change with what changed and why. Each write returns what it replaced: use that to undo.',
  '4. Plan only workout ids from list_workouts. Add a coach workout only for a session the library lacks.',
  '5. A new rider (get_briefing says so): run the short interview it gives, propose a first block week by week, and write it once they agree.',
  '6. A day can hold up to 3 sessions: add an easy ride alongside strength rather than over it, and ask before replacing or removing a session.',
  'Dates are the rider\'s, as get_briefing gives them. Keep answers short and plain.',
].join('\n');

/** The server's identity, with the rolling pin for clients that show a connector's icon. @param {Env} env */
export function serverInfo(env) {
  const o = issuerOf(env);
  return {
    name: 'rodillo', title: 'Rodillo', version: VERSION, websiteUrl: `${o}/`,
    icons: [
      { src: `${o}/icons/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
      { src: `${o}/icons/icon-192.png`, mimeType: 'image/png', sizes: ['192x192'] },
      { src: `${o}/icons/favicon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
    ],
  };
}

const CAPABILITIES = { tools: { listChanged: false } };
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS };
/** @param {unknown} body @param {number} [status] @param {Record<string, string>} [extra] */
const reply = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...extra } });
/** @param {unknown} id @param {number} code @param {string} message @param {unknown} [data] */
const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });

/**
 * A header value as sent, with the Base64 sentinel decoded (=?base64?...?=, Streamable HTTP "Value Encoding"). Pure.
 * @param {string | null} v
 */
export function headerValue(v) {
  if (v == null) return null;
  const m = v.match(/^=\?base64\?([A-Za-z0-9+/=]*)\?=$/);
  if (!m) return v;
  try { return new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0))); } catch { return null; }
}

/**
 * Which era a request is, and whether its headers agree with its body (2026-07-28 Server Validation). Pure.
 * @param {any} msg @param {Headers} h
 * @returns {{ era: 'modern' | 'legacy', version: string } | { status: number, error: ReturnType<typeof rpcError> }}
 */
export function eraOf(msg, h) {
  const meta = msg?.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  const header = h.get('mcp-protocol-version');
  if (meta === undefined) {
    // legacy: the version was agreed at initialize; 2025-06-18 and later repeat it in the header, 2025-03-26 didn't
    if (header && !LEGACY.includes(header) && msg?.method !== 'initialize') return { status: 400, error: rpcError(msg?.id, -32022, 'Unsupported protocol version', { supported: SUPPORTED, requested: header }) };
    return { era: 'legacy', version: header || '2025-03-26' };
  }
  if (meta !== MODERN) return { status: 400, error: rpcError(msg?.id, -32022, 'Unsupported protocol version', { supported: SUPPORTED, requested: meta }) };
  const why = header !== meta ? `MCP-Protocol-Version header ${header ? `"${header}" ` : ''}does not match the body's ${meta}`
    : headerValue(h.get('mcp-method')) !== msg.method ? 'Mcp-Method header missing or not the body\'s method'
      : ['tools/call', 'resources/read', 'prompts/get'].includes(msg.method) && headerValue(h.get('mcp-name')) !== (msg.params?.name ?? msg.params?.uri) ? 'Mcp-Name header missing or not the body\'s name'
        : null;
  if (why) return { status: 400, error: rpcError(msg.id, -32020, `Header mismatch: ${why}`) };
  return { era: 'modern', version: MODERN };
}

/**
 * Origin check (Streamable HTTP "Security"): absent is fine (server-side clients), and so is any https origin or a
 * local one; anything else (an opaque "null", plain http elsewhere) is refused. Bearer tokens, not cookies, carry the
 * rider here, so a page can't ride on a browser's sign-in. Pure.
 * @param {string | null} origin
 */
export function originOk(origin) {
  if (origin == null) return true;
  try {
    const u = new URL(origin);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname));
  } catch { return false; }
}

/**
 * Counts one tool call against the rider's day and touches the connection's last use (at most hourly). Returns the
 * calls so far today, this one included.
 * @param {Env} env @param {{ userId: string, grantId: string, usedAt: number | null }} who @param {number} now
 */
async function count(env, who, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  const stmts = [env.DB.prepare('INSERT INTO mcp_usage (user_id, day, calls) VALUES (?1, ?2, 1) ON CONFLICT (user_id, day) DO UPDATE SET calls = calls + 1 RETURNING calls').bind(who.userId, day)];
  if (!who.usedAt || now - who.usedAt > 3600_000) stmts.push(env.DB.prepare('UPDATE oauth_grants SET used_at = ?2 WHERE id = ?1').bind(who.grantId, now));
  if (now % 50 === 0) stmts.push(env.DB.prepare('DELETE FROM mcp_usage WHERE day < ?1').bind(new Date(now - 7 * 86_400_000).toISOString().slice(0, 10)));
  const res = await env.DB.batch(stmts);
  return Number(/** @type {any} */ (res[0].results[0])?.calls ?? 1);
}

/**
 * Handles /mcp.
 * @param {Request} req @param {Env} env @param {{ now?: () => number }} [deps]
 */
export async function mcpApi(req, env, { now = Date.now } = {}) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (!originOk(req.headers.get('origin'))) return reply(rpcError(null, -32600, 'Origin not allowed'), 403);
  if (req.method !== 'POST') return reply(rpcError(null, -32600, 'POST only: this server has no GET stream and no sessions'), 405, { allow: 'POST, OPTIONS' });
  const t = now();
  const who = await bearer(env, req, t);
  if (!who) {
    await readBody(req, 65_536).catch(() => null);
    const sent = /^Bearer\s/i.test(req.headers.get('authorization') || '');
    return reply(rpcError(null, -32001, 'Sign in to Rodillo first'), 401, { 'www-authenticate': challenge(env, sent ? 'invalid_token' : undefined) });
  }
  const text = await readBody(req, 65_536);
  if (text == null) return reply(rpcError(null, -32600, 'Request too large (64 KB at most)'), 413);
  let msg;
  try { msg = JSON.parse(text); } catch { return reply(rpcError(null, -32700, 'Parse error'), 400); }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return reply(rpcError(msg?.id, -32600, 'One JSON-RPC 2.0 request or notification per POST'), 400);
  const era = eraOf(msg, req.headers);
  if ('error' in era) return reply(era.error, era.status);
  if (msg.id === undefined) return new Response(null, { status: 202, headers: CORS }); // notifications (initialized, cancelled): nothing to do
  const modern = era.era === 'modern';
  /** @param {Record<string, unknown>} result */
  const ok = (result) => reply({ jsonrpc: '2.0', id: msg.id, result: modern ? { resultType: 'complete', ...result, _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo(env), ...(/** @type {any} */ (result)._meta || {}) } } : result });
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      return ok({ protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[0], capabilities: CAPABILITIES, serverInfo: serverInfo(env), instructions: INSTRUCTIONS });
    }
    case 'server/discover':
      return ok({ supportedVersions: SUPPORTED, capabilities: CAPABILITIES, instructions: INSTRUCTIONS, ...(modern ? { ttlMs: 3_600_000, cacheScope: 'private' } : { serverInfo: serverInfo(env) }) });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS, ...(modern ? { ttlMs: 3_600_000, cacheScope: 'public' } : {}) });
    case 'tools/call': return toolsCall(env, who, msg, ok, t);
    default:
      return reply(rpcError(msg.id, -32601, `Method not found: ${msg.method}`), modern ? 404 : 200);
  }
}

/**
 * tools/call: an unknown tool is a protocol error; a tool's own problem is a result with isError, so the model can
 * fix its arguments; the daily cap is a result the model can tell the rider about.
 * @param {Env} env @param {Awaited<ReturnType<typeof bearer>> & {}} who @param {any} msg
 * @param {(r: Record<string, unknown>) => Response} ok @param {number} t
 */
async function toolsCall(env, who, msg, ok, t) {
  const name = msg.params?.name;
  const args = msg.params?.arguments ?? {};
  if (!TOOLS.some((x) => x.name === name)) return reply(rpcError(msg.id, -32602, `Unknown tool: ${name}`), 200);
  if (!args || typeof args !== 'object' || Array.isArray(args)) return reply(rpcError(msg.id, -32602, 'arguments must be an object'), 200);
  const calls = await count(env, who, t);
  if (calls > DAILY_CALLS) {
    return ok({ content: [{ type: 'text', text: `Rodillo's daily limit of ${DAILY_CALLS} tool calls is used up for today. It resets at midnight UTC. Tell the rider, and try again tomorrow.` }], isError: true });
  }
  try {
    const r = await callTool(env, who, name, args, t);
    return ok({ content: [{ type: 'text', text: r.text }], isError: !!r.isError });
  } catch (e) {
    console.error('tool', name, /** @type {Error} */ (e)?.message);
    return ok({ content: [{ type: 'text', text: `Rodillo had a problem running ${name}. Try again in a moment.` }], isError: true });
  }
}
