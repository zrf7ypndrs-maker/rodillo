# rodillo-api: the data API (launch sessions 3, 4, 7 and 8)

Part 1 is what the app read and wrote in rodillo-data before the switch, taken from the code on `launch` (c28bf1f);
the github.io app on `main` still works this way until the cutover. Part 2 is the API that replaces it, one endpoint
per `GitHubSync` method. Since session 4 the app on `launch` goes through `js/api-sync.js` (`ApiSync`, the same
interface) and nothing in it calls GitHub.

## Part 1: what the app did with rodillo-data (github.io, before session 4)

All access goes through `GitHubSync` (js/sync.js), built by `syncClient()` in js/app.js (GitHub sign-in token, or a
pasted fine-grained token). Signed out, `syncClient()` is null and nothing personal is read or drawn
(`claude/rodillo-privacy.md`). Every file below is personal: rides, heart rate, FTP, plan, settings, the rider's own
workouts and the coach's notes.

### Files, shapes and who writes them

| File in rodillo-data | Shape | Read by | Written by | When |
| --- | --- | --- | --- | --- |
| `index.json` | `{ version: 1, rides: RideSummary[] }`, sorted by id | app (`refreshRemoteIndex`, `fetchIndex` before an import), tools/daily.mjs, review.mjs | `pushRide`, `pushRides`, `deleteRide` | after every ride, import or delete |
| `rides/YYYY/<id>.json` | `RideDoc` = `{ summary, intervals, segs?, streams, laps? }` (js/types.js) | ride page (`loadRideDoc`, then cached in IndexedDB `docs`) | `pushRide` (one ride), `pushRides` (import, one commit) | end of ride, retried on next launch (`syncPending`) |
| `coach/plan.json` | `Plan`: `name`, `ftp`, `ftpSetAt`, `ftpSource`, `ftpDeclinedAt`, `days` {day key: workout id or rest / strength, or a list of 2 to 3 of them (launch session 9, js/planday.js)}, `daily` {day key: coach decision}, `settings` {key: value}, `settingsSetAt` {key: ISO time}, and whatever else the coach keeps there | app on load (`loadCoachData`), daily.mjs | settings sync (`flushSettings` via `updatePlan`), FTP Keep after a ramp test (`declineTestFtp`), `starterPlan` (a friend's first plan), the coach (Claude sessions, daily.mjs flow) | settings: 1.5 s after a change, and on load; coach: mornings |
| `coach/workouts.json` | `{ version: 1, workouts: Workout[] }` | app on load, daily.mjs | the coach only (tools/scale.mjs, Claude sessions) | coach edits |
| `workouts/mine.json` | `MineDoc` = `{ version: 1, workouts: (Workout & { updatedAt })[], deleted: {id: ISO time} }` | app on load, daily.mjs | the builder (`flushMine` via `updateJson`) | on save / delete in the builder, and on load |
| `coach/PROGRAM.md`, `coach/DAILY.md` | Markdown | the coach | the coach (every plan change is logged in PROGRAM.md) | coach edits; the app never reads them |
| `garage/<model>.webp` | image | Garage (`loadBikePhoto`, raw `gh.api('/contents/...')`) | by hand | never from the app |

Ids saved in plans, settings and workouts (`mine-*`, coach workout ids, drivetrain and bike ids) are never renamed.

### Every call the app makes

| Caller | GitHubSync call | What it does |
| --- | --- | --- |
| `loadCoachData()` (app.js) | `getJson` x3: plan, coach workouts, mine | load on start and after sign-in; a missing plan in a friend's repo runs `starterPlan()` |
| `starterPlan()` | `api('')` (repo reachable?), `putJson(plan)` without sha, `getJson(plan)` on 409 / 422 | create `{ name: 'My plan', ftp, days: {} }` once, never overwrite |
| `flushSettings()` | `updatePlan(fn)` | pending settings (`rodillo.settingsPending`) into `plan.settings`, newest timestamp per key wins (`applyPending`) |
| `declineTestFtp()` | `updatePlan(fn)` | sets `plan.ftpDeclinedAt` |
| `flushMine()` | `updateJson('workouts/mine.json', fn, msg, emptyMine)` | pending builder edits (`rodillo.minePending`), newest per workout wins (`applyMinePending`) |
| `syncRide()` | `pushRide(doc)` | full ride file, then the index entry; returns the index, kept as `rodillo.remoteIndex` |
| `syncPending()` | `deleteRide(id)` per queued delete, `pushRide` per unsynced ride, then `refreshRemoteIndex()` | on launch, after sign-in, before sign-out |
| `refreshRemoteIndex()` | `getJson('index.json')` | the ride history (Training, Today, Calendar); drops local copies deleted elsewhere |
| `loadRideDoc()` | `getJson('rides/YYYY/<id>.json')` | the ride page, fresh from the repo for synced rides |
| `deleteRideEverywhere()` | `deleteRide(id)` | ride page Delete and the done page's Discard (queued in `rodillo.pendingDeletes` when offline) |
| Settings > Sync token row (settings.js) | `new GitHubSync(...).test()` | checks a pasted token can write |
| Settings > Sync import (settings.js) | `fetchIndex()`, then `pushRides(docs, msg, onProgress)` | Strava / Garmin / file import, one commit; the importer skips rides already in the index |
| Garage (garage.js) | `api('/contents/garage/<model>.webp')` | bike photos, signed in only |
| tools/daily.mjs, review.mjs, scale.mjs | files on disk in a rodillo-data clone | the morning coach; not the app |

### Conflicts today

- **Ride files**: `putJson` without a sha; on 409 / 422 (already there) it reads the sha and overwrites. A retry of the
  same ride overwrites the same file, so it never duplicates.
- **index.json**: read-modify-write with the sha, up to 3 tries on 409 / 422. The entry for an id is replaced, never
  added twice.
- **plan.json** (`updatePlan`) and **mine.json** (`updateJson`): read, apply `fn`, write with the sha; a stale sha
  (the coach or another device wrote in between) gets 409 / 422 and the whole read-apply-write runs again, up to 3
  tries. That retry is what keeps a coach edit and a settings change from overwriting each other. `fn` itself is
  idempotent (newest timestamp per key or per workout).
- **Import and delete** (`pushRides`, `deleteRide`): one git commit against the branch head; a moved head (the
  coach or the WHOOP workflow pushed) makes the ref update fail and the whole thing starts over, up to 3 tries.
- **Offline**: rides stay in IndexedDB until synced; settings, Mine edits and deletes queue in localStorage
  (`settingsPending`, `minePending`, `pendingDeletes`) and go out on the next load.

## Part 2: the API

Same origin as the app (`https://rodillo.app` since launch session 7; the workers.dev address answers 307 to it), so `fetch('/api/...')`
sends the session cookie and needs no CORS. JSON in and out, `cache-control: no-store` on every answer.

### Rules every endpoint follows
- **Signed in or 401.** The user is Better Auth's session user; every D1 query has `user_id = ?` from that session
  and every R2 key starts with that id. A ride id, doc name or key from the request never reaches another rider's
  data: another rider's ride id answers 404, the same as an id that doesn't exist.
- **Reads are GET** (405 `get_only` otherwise). **Writes are same-origin JSON POSTs** through `refuseRequest()`
  (src/admin.js): 405 `post_only`, 403 `cross_origin` (Origin must be this Worker's, Sec-Fetch-Site same-origin
  when sent), 415 `json_only`. Refusals come before the session check, so a cross-origin write is 403 even signed in.
- **Sizes are capped before parsing**: the body is read with a byte limit and refused with 413 `too_large` past it.
- **Early answers wait for the upload**: a write refused before its body is used (401, 403, 405, 415, 413) reads
  the body first (bounded, not parsed, up to 4 x the limit), so the app gets the answer instead of a reset
  connection.
- **Free plan, D1**: at most 13 queries per request, well under 50 (test/worker.mjs counts them, session check
  included): the session check is 2 (session, user), `/api/me` adds the role, a save adds one per ride (one batch)
  plus the index, a delete one statement plus the index. Better Auth reads the schema once per isolate (11 queries,
  not per request).
- **Free plan, CPU**: measured in test/worker.mjs (Batches, below).
- Errors are `{ error: '<code>' }` plus fields named below. Codes: `signed_out` 401, `cross_origin` 403,
  `not_found` 404, `get_only` / `post_only` 405, `stale` 409, `too_large` 413, `json_only` 415,
  `bad_request` / `bad_ride` / `bad_doc` / `bad_photo` 400, `not_configured` 503.

### Endpoints

| Endpoint | Body | Answer |
| --- | --- | --- |
| `GET /api/me` | | `{ user: { id, email, name, image }, role: 'admin' \| 'rider', limits }` |
| `GET /api/rides` | | the index: `{ version: 1, rides: RideSummary[] }`, sorted by id, same entries as index.json |
| `GET /api/rides/<id>` | | the ride file, same shape as `rides/YYYY/<id>.json`; 404 when it isn't this rider's |
| `POST /api/rides/save` | `{ rides: RideDoc[] }` (1 to `limits.batchRides`) | the index after the save |
| `POST /api/rides/delete` | `{ ids: string[] }` (1 to `limits.deleteIds`) | the index after the delete; ids already gone are fine |
| `GET /api/plan` | | `{ version, doc }`: doc is coach/plan.json as is; `{ version: 0, doc: null }` before the first write |
| `POST /api/plan` | `{ version, doc }` | `{ version }` (the new one) or 409 `{ error: 'stale', version, doc }` with the current one |
| `GET` / `POST /api/workouts` | same | coach/workouts.json: `{ version: 1, workouts: Workout[] }` |
| `GET` / `POST /api/mine` | same | workouts/mine.json: `{ version: 1, workouts: [], deleted: {} }` |
| `GET` / `POST /api/notes` | same, `doc` is a string | the coach's notes as plain text (today's coach/PROGRAM.md) |
| `GET /api/garage/<model>` | | a bike photo, `image/webp` bytes, `cache-control: private, no-store`; 404 when this rider has none |
| `POST /api/garage/<model>` | `{ image }`: the WebP file, base64 (at most `limits.photoBytes` bytes) | `{ ok: true, bytes }` |
| `GET /api/import/rides` | | admin only (session 7): `{ prints: { <ride id>: fingerprint \| null } }`, every ride of this account; 403 `admin_only` for a rider |
| `POST /api/import/rides` | `{ rides: RideDoc[], prints: string[] }` (one SHA-256 hex per ride) | admin only: a save like `/api/rides/save` that keeps each ride's fingerprint; the index |
| `GET /api/connections` | | session 8: `{ connections: [{ id, name, connectedAt, usedAt }] }`, the AI apps connected through `/mcp` (`MCP.md`), newest first |
| `POST /api/connections/disconnect` | `{ id }` | `{ ok: true }`: the connection and its tokens are gone at once; another rider's id (or one already gone) is 404 |
| `POST /api/account/delete` | `{ confirm: 'DELETE' }` | `{ ok: true, objects }`: everything of this rider's is gone (session 6, `deleteRider()`); 400 `confirm` without the word, 403 `admin_account` for the admin |

`limits` (also in the 413 answers): `{ rideBytes, batchBytes, batchRides, deleteIds, docBytes, notesBytes, photoBytes }`.

### The admin's rodillo-data import (session 7)
- Agustín's repo comes over from the app (Settings > Account > Import rodillo-data, admin only; js/dataimport.js): the
  browser reads GitHub's zip and writes through `ApiSync` like any client. Only the rides need something of their own:
  `POST /api/import/rides` saves exactly like `/api/rides/save` (same checks, server summaries, limits, idempotent by id)
  and also stores each ride's import fingerprint (`rides.import_print`, migration 0007: SHA-256 of the ride file's text as
  sent). `GET /api/import/rides` lists every ride id with its fingerprint, so a second run sends only rides whose file
  changed. A save from the app (`/api/rides/save`) writes NULL there, so the next import sends that ride again.
- Both refuse a rider with 403 `admin_only` (the role read from D1 on the request, as for /api/admin), signed out 401,
  and writes follow the usual same-origin JSON rules. A body's `prints` must be one 64-character lowercase hex per ride,
  else 400 `bad_request` and nothing is saved. D1: the read is one query after the role; the save is the save's.
- Everything else the import writes goes through the endpoints above with the admin's own session: the plan, workouts,
  mine and notes docs (read-modify-write with the version), bike photos, and `/api/rides/delete` for rides on the
  account that aren't in the zip (only after the admin confirms). No new table or R2 prefix: `deleteRider()` is unchanged.

### Bike photos (session 4)
- R2 `<user id>/garage/<model>.webp`, one per bike model (`<model>` is a `BIKE_MODELS` id from js/engine/garage.js,
  lowercase letters, digits and `-`, up to 64; anything else is 404). Same rules as the rest: signed in or 401,
  another rider's photo 404, writes same-origin JSON POSTs, the body capped before parsing.
- A write must be a WebP file (`RIFF....WEBP`, else 400 `bad_photo`) of at most `photoBytes` (256 KB; Agustín's are
  70 to 86 KB), else 413. Decoding the biggest takes about 2 ms of CPU (test/worker.mjs: 1.75 ms, cold 6.3). A write replaces the photo.
- The app only reads them (the Garage tiles and details). Nothing in the app uploads one yet: Agustín's two come over
  with session 7's import, through this POST.

### Rides
- **Saving is idempotent by ride id**: one row per (rider, ride id) in D1 (`INSERT ... ON CONFLICT DO UPDATE`), one
  R2 object at `<user id>/rides/<id>.json`. A retry, or the same ride from two devices, replaces the same ride;
  it never makes a second one. The file goes to R2 first, then the index row, so the index never lists a file that
  isn't there.
- **Summaries are worked out on the server** from the ride's own power stream, with the app's js/stats.js and
  js/zones.js (src/summary.js), at the ride's own `summary.ftp`, the same way `buildRide()` does: `durSec`, `kj`,
  `avgP`, `np`, `if`, `tss`, `ef`, `bests` (5 s to 60 min, incl. 1, 5 and 20 min), `zones` (seconds in Z1 to Z7).
  They replace what the client sent, in the index and in the stored file. A ride with no power stream (a heart-rate
  import) keeps the client's heart-rate TSS (`tssFrom: 'hr'`: it needs the whole import's threshold) and gets
  `np`, `if`, `avgP`, `kj`, `ef`, `zones` null and `bests` {}. Everything else (name, tags, intervals, compliance,
  HR, cadence, laps) is the client's, as today.
- **Checked on save**: `summary.id` like `2026-11-10T1832` (rideIdFor, plus up to 24 letters, digits, `_` or `-`),
  `summary.start` a date, `summary.ftp` 30 to 1000 W when there is power, `streams.power` 1 Hz watts 0 to 5000, at
  most 24 h. A bad ride refuses the whole batch with 400 `{ error: 'bad_ride', at, why }` and nothing is saved.
- **Deleting** removes the D1 rows first (one statement), then the R2 files. If R2 fails after D1, the file is
  unreachable (reads check D1) and goes with the account (session 6: `deleteRider()` deletes everything under the user id).

### Batches (client rule for session 4)
CPU per request is the free plan's 10 ms. Parse, check, summary and re-serialize cost about 12 ms per MB of ride
JSON, plus 1 to 2 ms for the session check. Measured (test/worker.mjs, Node, median of 25 after warm-up, cold first
run in brackets): a 1-hour ride (92 KB) 1.0 ms (1.8); a full batch, 3 rides in 230 KB, 2.4 ms (2.6); a 4-hour ride
alone (376 KB) 3.9 ms. The rest of a save is waiting on R2 and D1, which isn't CPU. So:
- A save carries at most `limits.batchRides` (10) rides and `limits.batchBytes` (256 KB) of JSON.
- One ride bigger than `batchBytes` goes alone, up to `limits.rideBytes` (384 KB, about 4 h recorded in the app or
  7 h imported, which has fewer streams). Bigger is 413: none exist today (Agustín's rides are about an hour).
- Packing: walk the rides in order, start a new batch when adding the next ride would pass either limit. A recorded
  ride (`pushRide`) is one batch. An import (`pushRides`) is a few: about 3 one-hour rides per batch.
  `onProgress(done, total)` after each batch.
- A 413 means the client's limits are stale: read `limits` from the answer and pack again.

### Versioned documents (plan, workouts, mine, notes)
- Each rider has one row per doc in D1 (`docs`, version starts at 1 and goes up by one per write).
- A write sends the version it read. Version 0 means "create": refused with 409 when the doc already exists (what
  GitHub's 422 for a missing sha did for `starterPlan()`). Any other stale version: 409 with the current version and
  doc, and nothing is written. The check and the write are one statement, so two writers can't both win.
- That is the settings sync's guard: `updatePlan(fn)` reads, applies `fn`, writes with the version it read, and on
  409 runs `fn` again on the current doc (the returned doc, no extra GET), up to 3 tries. A coach edit (session 9's
  MCP tools) goes through the same check, so neither overwrites the other.
- Shapes are the files' shapes, unchanged. Settings stay inside the plan (`settings`, `settingsSetAt`, `ftp`,
  `ftpSetAt`): there is no separate settings endpoint, so FTP and settings keep one version with the coach's edits.
- Checked on write: plan an object; workouts and mine objects with a `workouts` list; notes a string. Sizes:
  `docBytes` 512 KB for the JSON docs, `notesBytes` 256 KB for notes. Content is never rewritten: ids in plans and
  workouts are stored as sent.

### GitHubSync to the API (what js/api-sync.js implements in session 4)

| GitHubSync | API call | Notes |
| --- | --- | --- |
| `configured` | | true when signed in (a session, not a token) |
| `test()` | `GET /api/me` | 401 = signed out |
| `getJson(path)` | `GET /api/plan` / `workouts` / `mine` / `notes`, `GET /api/rides` for index.json, `GET /api/rides/<id>` for `rides/YYYY/<id>.json` | returns `{ sha: version, json: doc }`, or null when `doc` is null or the ride is 404, like GitHub's 404 |
| `putJson(path, obj, msg, sha)` | `POST /api/<doc>` `{ version: sha \|\| 0, doc }` | a 409 throws with `status: 409`, as GitHub's did |
| `putJsonFresh(path, obj, msg)` | GET then POST | unused by the app today |
| `updatePlan(fn, msg)` | `GET /api/plan`, then `POST` with that version, 3 tries on 409 | throws when there is no plan, as today |
| `updateJson(path, fn, msg, empty)` | the same on the path's doc; `empty()` when doc is null (version 0) | |
| `pushRide(ride)` | `POST /api/rides/save` `{ rides: [ride] }` | returns the index (`.rides`), as today |
| `pushRides(docs, msg, onProgress)` | `POST /api/rides/save` per batch (above) | returns the last index |
| `deleteRide(id)` | `POST /api/rides/delete` `{ ids: [id] }` | returns the index |
| (new, session 7) `deleteRides(ids)` | `POST /api/rides/delete` `{ ids }` | up to `limits.deleteIds`; the import's mirror |
| (new, session 7) `importPrints()`, `importRides(texts, prints, onProgress)` | `GET` / `POST /api/import/rides` | admin only; packed like `pushRides` with the fingerprints counted in each save's size |
| `fetchIndex()` | `GET /api/rides` | `.rides` |
| `api('')` (starterPlan's "repo reachable?") | not needed | the plan slot always exists; `putJson` with version 0 creates it |
| `api('/contents/garage/<model>.webp')` | `GET /api/garage/<model>` | `photo(model)`: a data URL, or null on 404; `putPhoto(model, bytes)` for the import |
| (new, session 6) `updateText(path, fn, msg)` | the notes doc's GET then POST, 3 tries on 409 | `fn(text)` returns the new text; the starter blocks' coach notes |
| (new, session 6) `deleteAccount()` | `POST /api/account/delete` | Delete my account |
| commit messages (`msg`) | ignored | no history in D1; the coach logs plan changes in the notes, as today in PROGRAM.md |

Path to endpoint: `coach/plan.json` plan, `coach/workouts.json` workouts, `workouts/mine.json` mine,
`coach/PROGRAM.md` notes, `index.json` rides, `rides/YYYY/<id>.json` rides/<id>.

### Storage
- D1 `rides` (migrations/0005_data_api.sql): primary key (user_id, id); `started_at`, `duration_s`, `tss` as
  columns for load queries (session 9's `training_load`); `summary` is the index entry as JSON text, so the index is
  one SELECT and is sent without parsing; `r2_key`, `bytes`, `saved_at`.
- D1 `docs`: primary key (user_id, name), name one of plan, workouts, mine, notes; `body` JSON text; `version`.
- R2 `rodillo-rides`: `<user id>/rides/<id>.json`, the ride file with the server's summary.
- R2 `rodillo-rides`: `<user id>/garage/<model>.webp`, the rider's bike photos (session 4).
- D1 `oauth_clients`, `oauth_grants`, `oauth_codes`, `oauth_tokens`, `mcp_usage` (session 8, 0008): the MCP server's OAuth
  and the daily tool-call count. Tokens, codes and secrets only as SHA-256. Rider rows go in `deleteSql()`. See `MCP.md`.
- 0005 replaces 0003's empty first-draft tables: ride ids are only unique per rider (two riders can start a ride
  in the same minute), so the key is (user_id, id); one rides row per ride means one write per save; settings live in
  the plan, so a separate settings table would split one version in two.

### Open (not in this session)
- The coach's DAILY.md (how the morning run works) is instructions for Claude, not rider data: it stays in the repo.
- The index is the whole history in one answer (about 1 KB per ride, 300 KB at 300 rides). A `since` filter can come
  later if it grows.
