-- Launch session 8: the OAuth authorization server for the MCP server at https://rodillo.app/mcp (src/oauth.js),
-- and the daily cap on tool calls (src/mcp.js). Everything here is in D1, nothing in KV (1,000 writes a day on free).
-- Tokens, codes and client secrets are stored only as SHA-256 hex of the value handed out.

-- An AI app that can ask a rider to connect: registered through Dynamic Client Registration (RFC 7591), or a
-- Client ID Metadata Document (client_id is an https URL, the document is fetched and kept here, refetched daily).
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,               -- DCR: rdc_<random>; CIMD: the document's https URL
  kind TEXT NOT NULL CHECK (kind IN ('dcr', 'cimd')),
  name TEXT NOT NULL,                -- client_name, shown on the consent page and in Settings > Account
  redirect_uris TEXT NOT NULL,       -- JSON array of exact URIs (http loopback ones match any port)
  auth_method TEXT NOT NULL CHECK (auth_method IN ('none', 'client_secret_basic', 'client_secret_post')),
  secret_hash TEXT,                  -- confidential DCR clients only
  uri TEXT,                          -- client_uri, if sent
  created_at INTEGER NOT NULL,
  fetched_at INTEGER                 -- CIMD: when the document was last read
);
CREATE INDEX oauth_clients_created_idx ON oauth_clients (created_at);

-- One rider's connection of one AI app: what Settings > Account lists, and what Disconnect removes.
CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,         -- the name at approval time, so the list reads right if the client goes
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,            -- https://rodillo.app/mcp: tokens are only good there (RFC 8707)
  created_at INTEGER NOT NULL,
  used_at INTEGER,
  UNIQUE (user_id, client_id)
);
CREATE INDEX oauth_grants_user_idx ON oauth_grants (user_id);

-- Authorization codes: single use, 5 minutes, bound to the client, redirect URI, PKCE challenge and resource.
CREATE TABLE oauth_codes (
  hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,           -- PKCE S256
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_codes_user_idx ON oauth_codes (user_id);

-- Access tokens (1 hour) and refresh tokens (60 days, rotated for public clients), one row each.
CREATE TABLE oauth_tokens (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at INTEGER NOT NULL,
  rotated_at INTEGER                 -- refresh: when it was swapped for a new one (a short grace for retries)
);
CREATE INDEX oauth_tokens_grant_idx ON oauth_tokens (grant_id);
CREATE INDEX oauth_tokens_user_idx ON oauth_tokens (user_id);

-- Tool calls per rider per UTC day (the daily cap, 500).
CREATE TABLE mcp_usage (
  user_id TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);
