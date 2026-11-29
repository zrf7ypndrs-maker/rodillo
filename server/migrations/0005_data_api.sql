-- The data API (launch session 3, server/API.md). Replaces 0003's first-draft tables, which nothing ever wrote:
-- ride ids are only unique per rider (two riders can start a ride in the same minute), so rides are keyed by
-- (user_id, id); the index entry lives on the ride's own row, so a save is one write per ride and the index one
-- SELECT; settings live inside the plan (one doc, one version), so they get no table of their own; the plan, the
-- coach's workouts, the rider's own workouts and the coach's notes are versioned docs in one table.
-- Deleting a user deletes all of it (ON DELETE CASCADE); R2 files go with the account-delete code (session 6).
-- Times are Unix milliseconds.
DROP TABLE ride_summaries;
DROP TABLE rides;
DROP TABLE settings;
DROP TABLE plans;

-- One row per ride. summary = the ride's index entry (RideSummary JSON, worked out on save by src/summary.js);
-- started_at, duration_s and tss are copies for load queries. The full file is in R2 at r2_key.
CREATE TABLE rides (
  user_id TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  id TEXT NOT NULL,                 -- the app's ride id, e.g. 2026-11-10T1832
  started_at INTEGER NOT NULL,
  duration_s INTEGER NOT NULL,
  tss REAL,
  r2_key TEXT NOT NULL,             -- <user id>/rides/<id>.json
  bytes INTEGER NOT NULL,
  summary TEXT NOT NULL,
  saved_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX rides_user_started_idx ON rides (user_id, started_at);

-- Versioned documents, the rodillo-data files' shapes unchanged: plan = coach/plan.json (settings inside it),
-- workouts = coach/workouts.json, mine = workouts/mine.json, notes = coach/PROGRAM.md as a JSON string.
-- A write must name the version it read (0 = create); the check and the write are one statement.
CREATE TABLE docs (
  user_id TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (name IN ('plan', 'workouts', 'mine', 'notes')),
  body TEXT NOT NULL,               -- JSON
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, name)
);
