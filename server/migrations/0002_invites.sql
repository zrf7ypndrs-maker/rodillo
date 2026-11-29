-- Invite codes (src/invites.js). Single use, 14 days by default, optionally tied to one Google address.
-- Times are Unix milliseconds. created_by and used_by are user ids (used_by is set by the atomic claim in the
-- create-user hook, with the id the new account then gets).
CREATE TABLE invites (
  code TEXT PRIMARY KEY,            -- shown form, e.g. K7M2-QX9P
  email TEXT,                       -- lowercased; NULL = any Google account
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by TEXT,
  used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX invites_created_by_idx ON invites (created_by, created_at);

-- Failed invite-code tries, for the limit of 10 per hour per address. key = salted SHA-256 of the client IP
-- (no raw IPs stored). Rows older than a day are deleted whenever a new failure is written.
CREATE TABLE invite_attempts (
  key TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX invite_attempts_key_at_idx ON invite_attempts (key, at);
CREATE INDEX invite_attempts_at_idx ON invite_attempts (at);
