# rodillo: instructions for Claude

Agustín's own indoor cycling app (vanilla JS). `main` is the github.io app (data in the sibling repo zrf7ypndrs-maker/rodillo-data); `launch` is the public app at https://rodillo.app (Worker in server/, data in the rider's Rodillo account) until session 10's cutover merges it.

**Project docs (`claude/rodillo-*.md`) live in the claude.ai Rodillo project, not in a repo.** Start from `claude/rodillo-code-status.md`; module, test and tooling detail is in `claude/rodillo-code-map.md`; `claude/rodillo-code-health.md` is the archive (look up, don't append). This file holds current rules only: feature detail goes in the feature's project doc, server detail in server/README.md (deploys and backend rules in full), server/API.md and server/MCP.md.

## Deploys
- main: `.github/workflows/pages.yml` ("Deploy"); launch: `.github/workflows/server.yml` ("Server"), the only way the Worker deploys. Both run lint, typecheck, unit tests with the coverage floor and smoke; any failure blocks the deploy. After a push, watch the run to `completed success` (`gh run list -R zrf7ypndrs-maker/rodillo -L 3`); stuck or flaky runs: server/README.md, Deploys.
- The build stamp (`?v=` on CSS and every JS import, against Bluefy's stale-JS freeze) is added only by the deploy, on its copy: never write an import with `?v=` (npm test fails), never run tools/stamp.mjs locally, and no comment with an example `?v=` id.

## Checks
- `npm run check` (~6 min): lint (unused names are errors), typecheck, unit tests with coverage floor (lines 90, branches 78, functions 85), browser smoke (test/smoke.mjs). On `launch` also `cd server && npm run typecheck && npm test` before asking to push.
- **Match the checking to the risk.** Default: `npm run check` once before pushing. CSS or screen change: `npm run visual -- --baseline` on the commit to compare against, `--only <scenes>` after each change (`--only ride` for ride screen code), the full set once at the end. Old-vs-new oracles, planted bugs and per-commit rechecks only for behavior-critical refactors (ride engine, controller, sync, importer). Docs-only: one `npm run check`.
- Recorded rides (test/rides.mjs): a change not meant to alter ride behavior passes them untouched; one that is meant to: `npm run rides:record`, paste its "What changed" in the commit message; new ride behavior goes in test/rides/scenarios.mjs.
- New logic: a pure function with a unit test. New screen, panel or ride control: a smoke step (the only automatic check of app.js, ui.js, garage.js, settings.js and the DOM halves of training, library and today). Smoke steps wait for the state (`waitForFunction` / `waitForSelector`), never check right after an action, and fix the clock when they depend on the day.
- Never lower the coverage floor. Lint errors: fix the code (no raised limits, disabled rules or eslint-disable). Bugs found along the way: own commit, with a test.
- Types: `// @ts-check` on every file in js/, `strict` off, shapes as JSDoc `@typedef`s in js/types.js (a new field goes there first). No blanket `any`; `@ts-expect-error` only with a reason. Ride and Bluetooth code: casts and JSDoc only. Web Bluetooth types: types/web-bluetooth.d.ts.

## Module rules
- A screen module exports `initX(deps)`, called from js/app.js, with a Deps type in js/types.js. Never import js/app.js from a module. DOM helpers from js/ui.js (which never reads `app`); day keys (`dkey`, `dayDate`, `addDays`, `mondayOf`) from js/dates.js, never a local copy. Lint enforces these, no `alert` / `confirm` / `prompt`, and complexity 25 per function.
- Pure renderers are plain exports with unit tests, taking `look` (theme, phone) and, when they need app state, one view argument `v` built at draw time.
- Settings never calls another screen's renderer: changes other screens show go through `refreshAfterSettings()`.
- Controller and keyboard: every button, key, verb and screen is a row in js/controls.js's pure table and test/controls.mjs's tables, never an `if` in a handler.
- `renderRide()` / `renderPhone()` run every engine tick (4 Hz): no per-tick work there. Ride screen effects: nothing per tick beyond a variable or class; heavy GPU effects need an Off setting.
- Ids saved in settings or plans (drivetrain presets, `BIKE_MODELS`, `BUILTIN_GEARINGS`, bike weights, workout ids) are never renamed.

## Product rules (hard)
- No `alert()`, `confirm()`, `prompt()`: `tell(text, title)` / `await ask(text, { title, ok, danger, typed })` from js/app.js (`danger`: red OK, focus on Cancel; `typed`: OK only once that word is typed).
- No em dashes in anything written for Agustín; summaries to him short and plain. No spending beyond the Claude subscription: no paid services.
- **Signed out on `launch`**: the root is Rodillo's public home page (`signInPage()`: what it is, Continue with Google, what Google sign-in is for, privacy and contact; Google's brand verification needs it), with no app screens, no demo and no other product named (no Zwift, no AI product names). The app's HTML is served only with a session.
- **Signed-out privacy gate**: signed in = a Rodillo session on `launch` (`signedIn()` / `syncClient()`), rodillo-data access on `main`. Without it nothing personal is drawn, even from a cache; a screen that goes signed out empties itself. A new localStorage key or store with rider data goes in `PRIVATE_KEYS` / `forgetHere()`. A session ending on its own wipes nothing; Sign out sends what's pending, asks before dropping what didn't reach the server, then forgets. `plans/current.json` is an empty public sample. Bike photos never go in this repo. Detail: `claude/rodillo-privacy.md`.
- **New riders start neutral**: no rider's own values in `DEFAULT_SETTINGS`, the garage default or `plans/current.json`. First-run setup shows once per rider (`starterPlan()`'s `setup: 'new'`, finished = `settings.setup = 'done'`).
- **One plan check**: `checkPlan()` in js/plancheck.js (what `tools/daily.mjs --check` runs). Anything that writes plan days (starter blocks, the MCP tools) is tested against it; never copy its rules.
- **Plan days** (launch session 9): a day in `plan.days` is one entry (a workout id, "rest" or "strength") or a list of 2 to 3. Read a day only through js/planday.js (`dayEntries`, `matchDay` for which ride counts for which entry); write it only through `setDay` / `dayValue`, which store a list only for 2 or more, so one-entry plans stay readable by github.io and the rodillo-data import. Rules in `checkPlan()`: at most 3, "rest" alone, "strength" once, `maxMinutes` per ride.
- **Starter blocks** (js/starter.js): library workouts only, only the picked days, never over the cap or over a day already planned, built inside `updatePlan()`'s function. Detail: `claude/rodillo-starter-blocks.md`.
- **Phone never changes desktop**: phone styles only in the one `PHONE_MQ` block of css/app.css; home-look panel rules stay behind `html:has(#home.active)`.
- Real training lives in rodillo-data until the cutover: read its `CLAUDE.md`, `coach/PROGRAM.md` and `coach/DAILY.md` before touching the plan; log every plan change in PROGRAM.md. Agustín's `mine-*` workouts are his: don't edit them without asking. Never write to a friend's repo.
- **Pushes**: never while Agustín is riding; ask before pushing ride or Bluetooth code, and on `launch` before every push. If add_repo (push) is refused, work on a read-only clone and retry after he says push. While the launch is in progress, a change pushed to `main` is merged into `launch` in the same session.

## Backend (server/, `launch` until the cutover; full rules: server/README.md, Backend rules)
- Worker `rodillo-api` at https://rodillo.app (workers.dev only redirects). Same code rules as js/; shapes in server/src/types.js; Worker tests only in server/test/worker.mjs; migrations numbered, never edit an applied one.
- Every D1 query carries the session's (or token's) user id and every R2 key starts with it; another rider's id is 404. /api writes are same-origin JSON POSTs through `refuseRequest()`; reads are GET. Every route gets its session through `sessionOf()` (paused riders are signed out there).
- A new table or R2 prefix with rider data goes in `deleteRider()`'s `deleteSql()` with a line in the delete-isolation test.
- The app's data goes only through js/api-sync.js (`ApiSync`): a new call is an endpoint + an `ApiSync` method + test/fake-api.mjs + an `appClient` test in server/test/worker.mjs.
- New HTML pages of the app go in `APP_PAGES` and wrangler.toml's `run_worker_first`; public pages never do.
- Free plan only: 10 ms CPU and under 50 D1 queries per request (measured in server/test/worker.mjs), no KV.
- **MCP server** (server/MCP.md): follow the MCP authorization spec as written, never tuned for one client. Tools take the rider only from the token; every write is a versioned `update()` that returns what it replaced; plan writes fail with checkPlan's words. A new tool gets a Worker test, a read-only or destructive annotation and a line in MCP.md. Server instructions stay under 1,500 characters, never name an assistant, and keep the tools to conversations about the rider's riding (unrelated chats never call Rodillo).

## Index (feature area: code, project doc)
- Today, Calendar, overview, home nav: js/today.js, js/app.js (`setTab`); `claude/rodillo-home-redesign.md` (current state section), `claude/rodillo-ux-roadmap.md`.
- Look (tokens, glow rule, phone vs desktop): css/app.css; `claude/rodillo-premium-look.md` (last section).
- Workouts library and groups: js/library.js; `claude/rodillo-home-redesign.md` (library), `claude/rodillo-ux-roadmap.md` item 10.
- Workout profiles and readout: js/profile.js; `claude/rodillo-status.md` (profile readout).
- Training tab, ride load: js/training.js, js/stats.js; `claude/rodillo-home-redesign.md` (ride load).
- Desktop ride screen, pause screen, slope aim, ramp test, rep scoring: js/ride.js, js/testcoach.js, js/engine/session.js; `claude/rodillo-ride-screen.md`.
- Phone ride screen: js/ridephone.js; `claude/rodillo-ride-screen.md`.
- End of ride and ride page: js/ridepage.js, js/sync.js (`rideSources()`); `claude/rodillo-ride-screen.md`.
- Workout format and timed messages: js/engine/workout.js; `claude/rodillo-workout-messages.md`.
- Controller and keyboard: js/controls.js; `claude/rodillo-code-map.md`, `claude/rodillo-fix-queue.md` (holds).
- Title music, countdown, tap sounds, haptics: js/music.js, js/countdown.js, js/sound.js, sounds/; `claude/rodillo-title-music.md`, `-countdown-sound.md`, `-sounds.md`. No sound on the ride screen except the countdown; new tappable controls go in js/sound.js's `ARM` selector (iPhone haptics).
- Bike garage: js/garage.js, js/engine/garage.js; `claude/rodillo-bike-garage.md`.
- Gearing (Garage's Gearing tab, mid-ride switch): js/garage.js, js/engine/drivetrain.js; `claude/rodillo-bike-gearing-split.md` (wins over the garage doc), `claude/rodillo-gearing-trainer.md`.
- Bike weight: js/engine/bikes.js; `claude/rodillo-bike-weight.md`.
- Trainer grade range: js/engine/trainers.js, js/settings.js; `claude/rodillo-gearing-trainer.md`.
- Virtual shifting in the trainer (Zwift protocol): js/ble/zwifthub.js, js/ble/trainer.js; `claude/rodillo-zwift-protocol.md`.
- Bluetooth reconnects and drops: js/ble/*; `claude/rodillo-ble-drops.md`.
- Real climbs and slope profiles: js/engine/climb.js, tools/climb.mjs; `claude/rodillo-slope-elevation.md`.
- Settings panel and settings sync, FTP prompt: js/settings.js, js/settings-sync.js; `claude/rodillo-settings-sync.md`.
- Starter blocks: js/starter.js, js/plancheck.js, js/setup.js (`openStarter`), `#hero-starter`; `claude/rodillo-starter-blocks.md`.
- Plan days with several sessions (reading, writing, which ride counts): js/planday.js, js/plancheck.js, js/today.js (`renderHeroMulti`, `heroMoreHtml`, `calMultiHtml`); `claude/rodillo-home-redesign.md` (several sessions a day).
- Export my data, Delete my account: js/account.js, js/zip.js, `deleteAccount()` in js/app.js, server/src/riders.js; `claude/rodillo-privacy.md`.
- Admin riders (list, pause, resume, delete on /admin): server/src/riders.js, server/src/admin.js, server/public/admin*.js; server/README.md.
- Sign-in and sync (`launch`): js/api-sync.js, js/sync.js (pure rules), js/app.js (`checkSession`, `syncClient`, `startSignIn`); server/API.md, `claude/rodillo-public-launch.md`. GitHub sign-in (js/auth.js, auth-worker/) is `main`'s: `claude/rodillo-github-signin.md`.
- Signed-out gate: js/app.js (`leaveData`, `forgetHere`), js/sync.js `shouldRecheck()`; `claude/rodillo-privacy.md`. Public privacy page: privacy.html (`#ai`: connected AI assistants).
- New riders: invites (server/), the public home page (`signInPage`), `starterPlan()`, first-run js/setup.js, Today's "No plan yet"; `claude/rodillo-public-launch.md`. Friends on github.io: `claude/rodillo-friend-setup.md`.
- Ride history import: js/importer.js, js/settings.js; `claude/rodillo-history-import.md`.
- rodillo-data import (admin) and parity: js/dataimport.js (`importPlan()` holds its plan rules), `/api/import/rides`, tools/parity.mjs; `claude/rodillo-history-import.md`, the launch plan's cutover runbook.
- Workout builder and Mine: js/builder.js, js/mine.js; `claude/rodillo-workout-builder.md`.
- Daily coach (no WHOOP since Nov 28): tools/daily.mjs, rodillo-data `coach/DAILY.md`, js/today.js (`heroCoach`, `coachCardHtml`); `claude/rodillo-coach-no-whoop.md`. From the cutover: the MCP tools (runbook step 8).
- Backend: server/; server/README.md, server/API.md, server/MCP.md, `claude/rodillo-public-launch.md`.
- MCP server, OAuth, connected AI apps in Settings > Account, the time zone setting: server/src/mcp.js, oauth.js, tools.js, coach.js, js/settings.js (`renderConnections`); server/MCP.md, `claude/rodillo-mcp.md`.
