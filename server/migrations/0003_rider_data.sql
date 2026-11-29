-- First versions of the rider-data tables. Session 3 (API) fills them and may add columns in a new migration.
-- One row per rider for plans and settings; each doc is the JSON the app syncs today (coach/plan.json,
-- settings.json), with a version number for the read-modify-write check. Ride files (FIT / JSON) live in R2
-- under r2_key; ride_summaries holds what's computed once on save (TSS, NP, zones, best efforts) so no request
-- has to read ride files. Deleting a user deletes all of it (ON DELETE CASCADE); R2 objects are deleted by the
-- account-delete code (session 6). Times are Unix milliseconds.
CREATE TABLE plans (
  user_id TEXT PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  doc TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE settings (
  user_id TEXT PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  doc TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE rides (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  bytes INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX rides_user_started_idx ON rides (user_id, started_at);

CREATE TABLE ride_summaries (
  ride_id TEXT PRIMARY KEY REFERENCES rides (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  duration_s INTEGER,
  tss REAL,
  summary TEXT NOT NULL,            -- JSON: np, zones, best efforts, ...
  computed_at INTEGER NOT NULL
);
CREATE INDEX ride_summaries_user_started_idx ON ride_summaries (user_id, started_at);
