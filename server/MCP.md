# rodillo-api: the MCP server and its OAuth (launch session 8)

A rider connects their own AI assistant to Rodillo by adding **https://rodillo.app/mcp** as a custom connector (Claude:
Customize > Connectors > Add custom connector; ChatGPT: Plugins > Add > Create MCP App; Gemini: Settings > Connected
Apps > Add a custom app; any client that follows the MCP authorization spec). The assistant opens Rodillo's sign-in,
the rider signs in with the same Google account and approves on Rodillo's consent page, which names the app. From then
on the assistant reads the rider's rides and changes their plan with the tools below, only for that rider.

Code: `src/mcp.js` (the endpoint), `src/oauth.js` (the authorization server), `src/tools.js` (the tools' reads and
writes), `src/coach.js` (what the tools say and do, pure), `public/consent.js` (the consent page's buttons),
`migrations/0008_oauth_mcp.sql`. Tests: `test/worker.mjs` (the whole flow on the real bundle) and `test/unit.mjs`.

## The endpoint
- Streamable HTTP at `/mcp`, POST only, JSON answers only: no SSE, no GET stream (405), no `Mcp-Session-Id`. Stateless,
  so every request is one short Worker request on the free plan.
- **Dual-era** (MCP 2026-07-28, Versioning: Backward Compatibility). Clients on 2025-03-26, 2025-06-18 or 2025-11-25
  open with `initialize` and are answered as those revisions say (no session). Clients on 2026-07-28 carry
  `io.modelcontextprotocol/protocolVersion` in each request's `_meta`; their `MCP-Protocol-Version`, `Mcp-Method` and
  `Mcp-Name` headers must match the body (400 with -32020 HeaderMismatch otherwise; Base64 sentinel decoded), an
  unknown version is 400 with -32022 and the supported list, an unknown method 404 with -32601. `server/discover`
  answers both eras. Results carry `resultType` and `serverInfo` in `_meta` for modern clients.
- Methods: `initialize`, `server/discover`, `ping`, `tools/list`, `tools/call`; notifications get 202.
- `serverInfo`: name `rodillo`, title `Rodillo`, `websiteUrl`, `icons` (the rolling pin: /icons/icon-512.png,
  /icons/icon-192.png, /icons/favicon.svg). `/favicon.ico` (public/favicon.ico, 16/32/48) is served at the root too.
- `instructions`: short (under 1,500 characters, a unit test checks), never naming an assistant: use the tools only in
  conversations about the rider's riding, training, plan or Rodillo and leave them alone otherwise (Agustín, Dec 1); then
  call `get_briefing` first, coach from the notes (never present a coach default as the rider's rule, keep to their days and cap), ask
  before every write and log it with `log_change`, use library ids, run the interview for a new rider; a day holds up
  to 3 sessions: add easy rides alongside strength rather than over it, ask before replacing or removing one (session 9).
- Origin: absent, any https origin or localhost is fine; anything else is 403. The rider is carried by a bearer
  token, never a cookie.
- Every request needs an access token. Without one (or a bad, expired, revoked, other-resource or paused-rider token):
  401 with `WWW-Authenticate: Bearer resource_metadata="https://rodillo.app/.well-known/oauth-protected-resource/mcp",
  scope="rodillo"` (plus `error="invalid_token"` when a token was sent). Claude starts sign-in only on a 401.
- `tools/call` counts against **500 calls per rider per UTC day** (`mcp_usage`); past it the tool answers with
  `isError` and a plain sentence the assistant can pass on. `tools/list` and the rest don't count.

## OAuth (the authorization server, issuer https://rodillo.app)
Written to the spec, not tuned for one client: Claude, ChatGPT and Gemini all go through the same paths.

| Path | What |
| --- | --- |
| `GET /.well-known/oauth-protected-resource/mcp` (and without `/mcp`) | RFC 9728: `resource` https://rodillo.app/mcp, `authorization_servers` [https://rodillo.app], `scopes_supported` [rodillo] |
| `GET /.well-known/oauth-authorization-server` | RFC 8414: endpoints, S256 only, `none` / `client_secret_basic` / `client_secret_post`, `client_id_metadata_document_supported: true`, `authorization_response_iss_parameter_supported: true` |
| `POST /oauth/register` | RFC 7591 Dynamic Client Registration (JSON). Redirect URIs https, or http on localhost / 127.0.0.1. `none` gets no secret; the RFC's default `client_secret_basic` gets one (stored hashed). 300 a day in all; unused ones go after 30 days |
| `GET /oauth/authorize` | Unknown client or redirect URI: a page, never a redirect. Request problems (no PKCE, not S256, other resource, not `code`): back to the client with `error`, `state`, `iss`. Signed out: "Sign in to connect <app>" (Continue with Google, back here). Signed in: the consent page |
| `POST /oauth/decision` | The consent page's Approve / Cancel (same origin, JSON, the page's signed ticket, 10 minutes, bound to the rider). Answers where the browser goes next: the client's redirect URI with `code` (or `error=access_denied`), `state`, `iss` |
| `POST /oauth/token` | Form-encoded (JSON accepted). `authorization_code` with PKCE S256 (single-use code, 5 minutes, same client and redirect URI); `refresh_token` |
| `POST /oauth/revoke` | RFC 7009: an access token goes alone; a refresh token ends the whole connection (Gemini revokes on disconnect) |

- **Clients**: Client ID Metadata Documents (an https `client_id` with a path: fetched with no redirects, 5 s, 16 KB,
  `client_id` must equal the URL, public clients only, kept in `oauth_clients` and read again after a day; the last
  good copy is used if the document is briefly unreachable) and DCR. Claude uses CIMD only when the metadata lists both
  `client_id_metadata_document_supported` and `none`, which it does.
- **Redirect URIs** match exactly, except http loopback ones, which match with any port (RFC 8252; Claude Code uses
  `http://localhost:<port>/callback`). The consent page shows where it goes back to, and warns when the app's only
  redirects are on the rider's own computer.
- **Resource** (RFC 8707): every code, grant and token is for https://rodillo.app/mcp. Left out (Gemini) means that one;
  anything else is `invalid_target`.
- **Scope**: one, `rodillo` (plus `offline_access` echoed when asked). Unknown scopes are left out of the grant.
- **Tokens**: opaque random values, stored only as SHA-256 in D1 (`oauth_tokens`), never in KV. Access 1 hour; refresh
  60 days. Public clients' refresh tokens rotate (OAuth 2.1); the old one still works for 60 s (a retried answer), and
  used again after that it ends the connection. Confidential clients keep the same refresh token, extended.
- **Paused and deleted riders**: every token check, code exchange and refresh reads `"user"."pausedAt"` in the same
  query, so a paused rider's assistant gets 401 / `invalid_grant` at once and works again on Resume. `deleteRider()`
  deletes tokens, codes, grants and the call count (`deleteSql()`, tested with rider A deleted and rider B untouched).
- **One connection per rider and app** (`oauth_grants`, unique on user and client): Settings > Account lists them by
  the app's name (`GET /api/connections`) with Disconnect (`POST /api/connections/disconnect { id }`, src/data.js), which
  deletes the grant and its tokens at once. Another rider's id is 404.
- **Free plan**: a tool call is 3 to 5 D1 queries (token check, the count, the data, a write), get_briefing about 3 ms
  of CPU with a year of rides (test/worker.mjs measures both).

## Tools
All scoped to the token's rider (every query carries that user id). Answers are small JSON text (summaries, never
second-by-second data). Read tools are marked `readOnlyHint: true`, writes `destructiveHint: true`, so the assistant
asks before writing. "Today" and every date use the rider's time zone (`plan.settings.timeZone`, sent by the app from
the browser and updated when it changes; until then America/Chicago, and the briefing says so).

| Tool | What |
| --- | --- |
| `get_briefing` | First call in a conversation about the rider's riding (never in unrelated ones). Today, the rider's rules / goal / current block and the last change-log lines from the coach notes (by heading), today and the next 7 days (workout, minutes, TSS, notes, optional, coach decisions, what was ridden), Fitness / Fatigue / Form now and this week, plan done (4 weeks), the last 5 rides in one line each, FTP and when it was set, the latest coach decisions, and `status` (rides, plan empty / starter / coached / ended). A new rider gets `newRider`: the short interview, the coach defaults and what to do next |
| `get_rides` | `since`, `limit` (20, at most 100): one line per ride, newest first |
| `get_ride` | One ride's summary and intervals (target, average, %, HR, cadence), from its R2 file through the rider's own index row |
| `training_load` | `days` (42, 7 to 120): Fitness / Fatigue / Form series, 8 weeks of load by zone, time in zones (this week, 28 days), plan done and interval scores, 90-day power curve, FTP estimates. js/stats.js, the Training tab's numbers |
| `list_workouts` | `source` (library, coach, Mine), `tag`: ids, minutes, estimated TSS, ERG or slope, hard |
| `get_plan` | `from`, `to` (at most 62 days). A day's `plan` is its one entry as before, or a list in order for a day with several sessions |
| `set_days` | `days: [{ date, add? | remove? | workouts? | workout?, replace?, note?, optional?, decision? }]`, one way to change the entries per day (launch session 9): `add` an entry to what the day has (an easy ride next to strength; on a rest day it replaces the rest), `remove` one, `workouts` the whole list (1 to 3), `workout` the one entry or null to clear the day; none of them changes only the note / optional / decision. **Replacing or removing an entry the day has needs `replace: true`**; without it nothing is written and the answer names what the day holds (a reorder or an addition never needs it). `decision` is the daily coach's call (`plan.daily[date]`: `{ action: kept / scaled / swapped / moved / rest, reason }`, shown on Today; null removes it). Dates 60 days back to 400 ahead. The whole plan goes through `checkPlan()`; only problems the write adds fail it (unknown id, a ride over `maxMinutes`, more than 3, rest not alone, strength twice), with checkPlan's own words and nothing written. Answers `replaced` (each day as it was, with `workout` or `workouts` and `replace: true`: sending it back restores the plan exactly, lists included) |
| `add_workout` | `workout { id: "coach-...", name, steps, description?, tags? }`, checked by the workout engine (flattens, every step has a duration or distance, up to 6 hours). Never a library or Mine id. `{ id, remove: true }` removes a coach workout no plan day from today on uses. Answers `replaced` |
| `set_ftp` | `watts` (50 to 600), `source`: `plan.ftp`, `ftpSetAt`, `ftpSource` (the app takes it like any newer FTP). Answers the old values |
| `get_notes` | The coach notes in full |
| `log_change` | Appends `- <today>: <text> (<app name>)` at the end of the notes' `## Change log` (made if missing) |

**Writes never drop another device's change**: each is a read-modify-write of the doc with its version (the same
check the app's writes use); on a conflict the change is applied again to the newer doc, up to 4 times. A brand-new
rider's plan, if the assistant writes before the app did, is the app's own starter shape (`setup: 'new'`), so first-run
setup still shows.

The workout library comes from `.site/workouts/library.json` (every public workout in one file, written by
`tools/site.mjs`), read once per isolate through the assets binding.
