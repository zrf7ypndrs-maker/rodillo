// Pure parts: invite code format, the /join page's words, the data API's checks, and the account rules (session 6:
// what a delete touches, who can be paused or deleted, the riders list, the paused page). No Worker needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALPHABET, CODE_LENGTH, inviteState, newCode, normalizeCode, normalizeEmail } from '../src/invites.js';
import { joinView } from '../public/join-messages.js';
import { createInput, listState, refuseRequest } from '../src/admin.js';
import {
  RIDER_LABEL, actionsFor, ago, countLine, detailLine, emailConfirms, errorText, expiresIn, localDates, riderActions, riderCount, riderError, riderLine,
  shareData, shareText,
} from '../public/admin-view.js';
import { adminPage as adminPageHtml, escapeHtml, notAllowedPage, pausedPage, signInPage } from '../src/pages.js';
import { activeSession, deleteSql, ownKeys, refuseTarget, toMs, toRider } from '../src/riders.js';
import { signInView } from '../public/signin-view.js';
import { migrationsSql } from '../tools/auth-schema.mjs';
import { checkDoc, indexJson, readBody, rideKey, routeOf } from '../src/data.js';
import { LIMITS } from '../src/limits.js';
import { RIDE_ID, checkRide, powerSummary, prepareRides, serverSummary } from '../src/summary.js';

test('codes look like K7M2-QX9P and use only unambiguous characters', () => {
  for (const ch of '01ILOU') assert.ok(!ALPHABET.includes(ch), `${ch} is easy to misread`);
  assert.ok(CODE_LENGTH >= 8);
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const c = newCode();
    assert.match(c, new RegExp(`^[${ALPHABET}]{4}-[${ALPHABET}]{4}$`));
    seen.add(c);
  }
  assert.equal(seen.size, 2000, 'no repeats in 2000 codes');
});

test('newCode keeps every character equally likely (bytes past the last full alphabet are skipped)', () => {
  let i = 0;
  const bytes = [255, 250, 240, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  const c = newCode((b) => { b.set(bytes.slice(i, i + b.length)); i += b.length; return b; });
  assert.equal(c, `${ALPHABET[0]}${ALPHABET[1]}${ALPHABET[2]}${ALPHABET[3]}-${ALPHABET.slice(4, 8)}`, '255, 250 and 240 (>= 240) were skipped');
});

test('a typed code is matched however it is written', () => {
  for (const s of ['K7M2-QX9P', 'k7m2-qx9p', 'K7M2QX9P', ' k7m2 qx9p ', 'K7M2–QX9P']) assert.equal(normalizeCode(s), 'K7M2-QX9P', s);
  for (const s of ['', 'K7M2-QX9', 'K7M2-QX9PP', 'K0M2-QX9P', 'KIM2-QX9P', null, 42]) assert.equal(normalizeCode(s), null, String(s));
  assert.equal(normalizeEmail('  Ana@Example.COM '), 'ana@example.com');
  assert.equal(normalizeEmail(''), null);
});

test('inviteState: revoked wins, then used, then expired, then email', () => {
  const row = { code: 'X', email: 'ana@example.com', created_by: 'a', created_at: 0, expires_at: 100, used_by: null, used_at: null, revoked_at: null };
  assert.equal(inviteState(null, 50), 'unknown');
  assert.equal(inviteState(row, 50), 'ok');
  assert.equal(inviteState(row, 50, 'ana@example.com'), 'ok');
  assert.equal(inviteState(row, 50, 'bob@example.com'), 'wrong_email');
  assert.equal(inviteState(row, 50, null), 'wrong_email', 'an unverified address never matches an email-bound invite');
  assert.equal(inviteState({ ...row, email: null }, 50, 'bob@example.com'), 'ok');
  assert.equal(inviteState(row, 100), 'expired');
  assert.equal(inviteState({ ...row, used_at: 10 }, 200), 'used');
  assert.equal(inviteState({ ...row, used_at: 10, revoked_at: 20 }, 50), 'revoked');
});

test('/join says something clear for every way an invite can fail', () => {
  const ok = joinView({ status: 'ok', code: 'K7M2-QX9P' });
  assert.equal(ok.tone, 'ready');
  assert.ok(ok.google && !ok.field);
  assert.match(ok.body, /K7M2-QX9P/);
  assert.match(joinView({ status: 'ok', code: 'K7M2-QX9P', bound: true }).body, /Google account the invite was sent to/);

  const cases = {
    missing: /invite-only/, unknown: /8 letters and numbers/, used: /already/, expired: /14 days/,
    revoked: /cancelled/, wrong_email: /different Google address/, too_many: /Wait an hour/,
  };
  for (const [status, re] of Object.entries(cases)) {
    const fromCheck = joinView({ status });
    const fromGoogle = joinView({ error: `invite_${status}` });
    assert.equal(fromCheck.tone, status === 'missing' ? 'info' : 'problem', status);
    assert.match(`${fromCheck.title} ${fromCheck.body}`, re, status);
    assert.deepEqual(fromGoogle, fromCheck, `${status}: same words before and after Google`);
  }
  assert.ok(joinView({ status: 'missing' }).signIn, 'an existing rider can still sign in from a link with no code');
  assert.ok(joinView({ error: 'invite_wrong_email' }).google, 'wrong account: offer Google again');
  assert.match(joinView({ error: 'access_denied' }).title, /didn't finish/, 'any other Google error');

  const done = joinView({ done: true, email: 'ana@example.com' });
  assert.equal(done.tone, 'done');
  assert.match(done.body, /ana@example\.com/);
  assert.ok(done.open, 'Rodillo opens at the root now: a button to it');
  assert.doesNotMatch(done.body, /soon|GitHub/);
});

test('the sign-in page at the root: invite-only, and a clear line for every way Google can come back', () => {
  const plain = signInView();
  assert.equal(plain.title, 'Rodillo is invite-only');
  assert.equal(plain.error, '');
  assert.match(signInView({ signin: 'failed', error: 'invite_missing' }).error, /isn't in Rodillo yet.*invite/);
  assert.match(signInView({ error: 'invite_used' }).error, /invite/);
  assert.match(signInView({ signin: 'failed', error: 'access_denied' }).error, /didn't finish/);
  assert.match(signInView({ signin: 'failed' }).error, /didn't finish/);
  assert.match(signInView({ signin: 'done' }).error, /cookies/);
  for (const v of [plain, signInView({ signin: 'done' }), signInView({ error: 'x' })]) assert.doesNotMatch(`${v.title} ${v.body} ${v.error}`, /GitHub|demo/i);
});

test('the root signed out is the public home page: what Rodillo is, sign-in, Google use, privacy and contact, no app', () => {
  const html = signInPage();
  assert.match(html, /Rodillo is invite-only/);
  assert.match(html, /Continue with Google/);
  assert.match(html, /invite link/);
  // launch session 8, Google's brand verification: the name and logo as on the consent screen, the app's purpose,
  // what Google sign-in is for, the privacy link exactly as the consent screen has it, a contact; indexable
  assert.match(html, /<p class="name">Rodillo<\/p>/);
  assert.match(html, /src="\/icons\/icon-192\.png"/);
  for (const want of [/indoor cycling app/, /web browser/, /smart trainer, heart rate strap and handlebar controllers/, /ERG mode/, /slope mode/, /training plan/, /connect your own AI assistant/]) assert.match(html, want);
  assert.match(html, /What Google sign-in is for/);
  assert.match(html, /name and email address/);
  assert.match(html, /only to identify your account/);
  assert.match(html, /href="https:\/\/rodillo\.app\/privacy"/);
  assert.match(html, /href="mailto:agustin\.lagoscharme@gmail\.com"/);
  assert.match(html, /<meta name="description"/);
  assert.doesNotMatch(html, /noindex/);
  assert.doesNotMatch(html, /zwift|claude|chatgpt|gemini/i, 'no other product named on the public page (Agustín, Dec 1)');
  assert.doesNotMatch(html, /js\/app\.js|Demo|id="home"|data-tab/);
  assert.match(adminPageHtml(), /noindex/, 'the admin page stays out of search');
});

test('nothing written for Agustín has an em dash', async () => {
  const fs = await import('node:fs');
  const files = ['public/join.html', 'public/join-messages.js', 'public/join.js', 'public/admin.js', 'public/admin-view.js', 'public/admin.css', 'public/signin.js', 'public/signin-view.js', 'src/auth.js', 'src/index.js', 'src/invites.js', 'src/admin.js', 'src/pages.js', 'tools/site.mjs', 'migrations/0004_roles.sql', 'README.md'];
  for (const f of files) assert.ok(!fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').includes(String.fromCharCode(0x2014)), f);
});

test('migration 0004 makes Agustín the only admin and everyone else a rider', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const sql = migrationsSql();
  const cut = sql.indexOf('ALTER TABLE "user" ADD COLUMN role');
  db.exec(sql.slice(0, cut)); // 0001 to 0003, then accounts as they exist live, then 0004
  const add = db.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)');
  add.run('a', 'Agustín', 'Agustin.LagosCharme@gmail.com', '2026-11-29', '2026-11-29');
  add.run('b', 'Friend', 'friend@example.com', '2026-11-29', '2026-11-29');
  db.exec(sql.slice(cut));
  const roles = Object.fromEntries(db.prepare('SELECT id, role FROM "user"').all().map((r) => [r.id, r.role]));
  assert.deepEqual(roles, { a: 'admin', b: 'rider' });
  add.run('c', 'New', 'new@example.com', '2026-11-30', '2026-11-30');
  assert.equal(db.prepare('SELECT role FROM "user" WHERE id = ?').get('c').role, 'rider', 'new accounts are riders');
  assert.throws(() => db.exec('UPDATE "user" SET role = \'owner\''), /CHECK/);
});

test('list states and create input', () => {
  const now = 1_000;
  assert.equal(listState({ used_at: null, revoked_at: null, expires_at: 2_000 }, now), 'unused');
  assert.equal(listState({ used_at: null, revoked_at: null, expires_at: 1_000 }, now), 'expired');
  assert.equal(listState({ used_at: 500, revoked_at: null, expires_at: 2_000 }, now), 'used');
  assert.equal(listState({ used_at: 500, revoked_at: 600, expires_at: 2_000 }, now), 'revoked');
  assert.deepEqual(createInput({}), { email: null, days: 14 });
  assert.deepEqual(createInput(null), { email: null, days: 14 });
  assert.deepEqual(createInput({ email: ' A@B.co ', days: '7' }), { email: 'a@b.co', days: 7 });
  assert.deepEqual(createInput({ email: '' }), { email: null, days: 14 });
  for (const email of ['nope', 'a@b', 'a b@c.de', 42, `${'x'.repeat(250)}@b.co`]) assert.deepEqual(createInput({ email }), { error: 'bad_email' }, String(email));
  for (const days of [0, 31, 1.5, 'x', -3]) assert.deepEqual(createInput({ days }), { error: 'bad_days' }, String(days));
});

test('refuseRequest: POST, same origin, JSON', () => {
  const base = 'https://rodillo-api.zrf7ypndrs.workers.dev';
  const req = (method, headers) => new Request(`${base}/api/admin/invites`, { method, headers });
  const good = { origin: base, 'content-type': 'application/json' };
  assert.equal(refuseRequest(req('POST', good), base), null);
  assert.equal(refuseRequest(req('POST', { ...good, 'content-type': 'application/json; charset=utf-8', 'sec-fetch-site': 'same-origin' }), base), null);
  assert.deepEqual(refuseRequest(req('GET', good), base), { status: 405, error: 'post_only' });
  assert.deepEqual(refuseRequest(req('POST', { ...good, origin: 'https://rodillo-api.zrf7ypndrs.workers.dev.evil.example' }), base), { status: 403, error: 'cross_origin' });
  assert.deepEqual(refuseRequest(req('POST', { ...good, origin: 'http://rodillo-api.zrf7ypndrs.workers.dev' }), base), { status: 403, error: 'cross_origin' });
  assert.deepEqual(refuseRequest(req('POST', { 'content-type': 'application/json' }), base), { status: 403, error: 'cross_origin' });
  assert.deepEqual(refuseRequest(req('POST', { origin: base }), base), { status: 415, error: 'json_only' });
});

test('/admin words: detail lines, buttons, share text, counts, errors', () => {
  const dates = localDates('UTC');
  const now = Date.UTC(2026, 10, 29, 15, 0);
  const DAY = 86_400_000;
  const inv = { code: 'K7M2-QX9P', link: 'https://x.dev/join?code=K7M2-QX9P', email: null, state: 'unused', created_at: now, expires_at: now + 14 * DAY,
    used_at: null, used_by_email: null, used_by_name: null, revoked_at: null };
  assert.equal(detailLine(inv, now, dates), 'Any Google account. Expires in 14 days (Dec 13)');
  assert.equal(detailLine({ ...inv, email: 'ana@x.com', expires_at: now + DAY + 5 }, now, dates), 'For ana@x.com. Expires in 1 day (Nov 30)');
  assert.equal(expiresIn(now + 3_600_000, now), 'in under a day');
  assert.equal(expiresIn(now + 14 * DAY - 60_000, now), 'in 14 days', 'just created');
  assert.equal(detailLine({ ...inv, state: 'used', used_at: Date.UTC(2026, 10, 29, 14, 5), used_by_email: 'ana@x.com', used_by_name: 'Ana' }, now, dates), 'Used by Ana (ana@x.com), Nov 29, 14:05');
  assert.equal(detailLine({ ...inv, state: 'used', used_at: now }, now, dates), 'Used by a deleted account, Nov 29, 15:00');
  assert.equal(detailLine({ ...inv, state: 'revoked', revoked_at: now }, now, dates), 'Any Google account. Revoked Nov 29');
  assert.equal(detailLine({ ...inv, state: 'expired', expires_at: now - DAY }, now, dates), 'Any Google account. Expired Nov 28');
  assert.deepEqual(actionsFor(inv), ['copy', 'share', 'revoke']);
  for (const state of ['used', 'expired', 'revoked']) assert.deepEqual(actionsFor({ ...inv, state }), [], state);
  const share = shareData(inv, dates);
  assert.equal(share.url, inv.link);
  assert.match(share.text, /until Dec 13/);
  assert.equal(shareText(share), `${share.text} ${inv.link}`);
  assert.equal(countLine([]), '');
  assert.equal(countLine([inv, { ...inv, state: 'used' }]), '1 unused of 2');
  assert.match(errorText('bad_email'), /Leave it empty/);
  assert.match(errorText('not_revocable'), /already used or revoked/);
  assert.match(errorText('weird', 500), /500/);
  assert.match(errorText(undefined), /No connection/);
});

test('the not-allowed page escapes the email and offers sign-in only when signed out', () => {
  assert.equal(escapeHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  const rider = notAllowedPage({ signedIn: true, email: '<b>@x.com' });
  assert.match(rider, /&lt;b&gt;@x\.com/);
  assert.doesNotMatch(rider, /<b>@/);
  assert.doesNotMatch(rider, /admin\.js/);
  assert.match(notAllowedPage({ signedIn: false }), /id="signin"/);
});

test('site build: app files stamped, public/ may only add or match, Worker paths stay free', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { checkStamp } = await import('../tools/site.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-'));
  fs.mkdirSync(path.join(dir, 'js'));
  const html = (v) => `<link href="css/app.css${v}"><script src="js/app.js${v}"></script>`;
  fs.writeFileSync(path.join(dir, 'index.html'), html('?v=202611291200'));
  fs.writeFileSync(path.join(dir, 'whoop.html'), '');
  fs.writeFileSync(path.join(dir, 'js', 'app.js'), "import { x } from './ui.js?v=202611291200';");
  checkStamp(dir, '202611291200');
  assert.throws(() => checkStamp(dir, '202611291201'), /expected one build id/);
  fs.writeFileSync(path.join(dir, 'js', 'ui.js'), "import { y } from './dates.js';");
  assert.throws(() => checkStamp(dir, '202611291200'), /unstamped import in js\/ui\.js/);
  fs.rmSync(path.join(dir, 'js', 'ui.js'));
  fs.writeFileSync(path.join(dir, 'index.html'), html(''));
  assert.throws(() => checkStamp(dir, '202611291200'), /unstamped link/);
  fs.rmSync(dir, { recursive: true });
});

// ------------------------------------------------------------------ data API (session 3): the pure parts

test('migration 0005: rides keyed per rider, one docs table, the first-draft tables gone', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(migrationsSql());
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  for (const gone of ['plans', 'settings', 'ride_summaries']) assert.ok(!tables.includes(gone), gone);
  const add = db.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)');
  add.run('a', 'A', 'a@example.com', '2026-11-29', '2026-11-29');
  add.run('b', 'B', 'b@example.com', '2026-11-29', '2026-11-29');
  const ride = db.prepare('INSERT INTO rides (user_id, id, started_at, duration_s, tss, r2_key, bytes, summary, saved_at) VALUES (?, ?, 1, 60, 1, ?, 1, ?, 1)');
  ride.run('a', '2026-11-29T0700', 'a/rides/2026-11-29T0700.json', '{}');
  ride.run('b', '2026-11-29T0700', 'b/rides/2026-11-29T0700.json', '{}'); // same minute, another rider: fine
  assert.throws(() => ride.run('a', '2026-11-29T0700', 'x', '{}'), /UNIQUE|PRIMARY/);
  db.prepare("INSERT INTO docs (user_id, name, body, version, updated_at) VALUES ('a', 'plan', '{}', 1, 1)").run();
  assert.throws(() => db.prepare("INSERT INTO docs (user_id, name, body, version, updated_at) VALUES ('a', 'settings', '{}', 1, 1)").run(), /CHECK/);
  db.prepare("DELETE FROM \"user\" WHERE id = 'a'").run();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM rides WHERE user_id = 'a'").get().n, 0, 'a deleted user takes their rides');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM docs').get().n, 0);
});

test('routeOf: every data path, reads GET only, unknown paths and bad ride ids 404', () => {
  assert.deepEqual(routeOf('GET', '/api/me'), { op: 'me', kind: 'read' });
  assert.deepEqual(routeOf('GET', '/api/rides'), { op: 'index', kind: 'read' });
  assert.deepEqual(routeOf('GET', '/api/rides/2026-11-10T1832'), { op: 'ride', kind: 'read', id: '2026-11-10T1832' });
  assert.deepEqual(routeOf('POST', '/api/rides/save'), { op: 'save', kind: 'write' });
  assert.deepEqual(routeOf('GET', '/api/rides/save'), { op: 'save', kind: 'write' }, 'refuseRequest answers 405');
  assert.deepEqual(routeOf('POST', '/api/rides/delete'), { op: 'delete', kind: 'write' });
  for (const n of ['plan', 'workouts', 'mine', 'notes']) {
    assert.deepEqual(routeOf('GET', `/api/${n}`), { op: 'getDoc', kind: 'read', name: n });
    assert.deepEqual(routeOf('POST', `/api/${n}`), { op: 'putDoc', kind: 'write', name: n });
  }
  assert.deepEqual(routeOf('POST', '/api/rides'), { status: 405, error: 'get_only' });
  assert.deepEqual(routeOf('PUT', '/api/plan'), { status: 405, error: 'get_only' });
  for (const p of ['/api/rides/..%2Fx', '/api/rides/abc', '/api/rides/%E0%A4%A', '/api/rides/', '/api/settings', '/api/plans']) assert.deepEqual(routeOf('GET', p), { status: 404, error: 'not_found' }, p);
  assert.equal(rideKey('u1', '2026-11-10T1832'), 'u1/rides/2026-11-10T1832.json');
  for (const id of ['2026-11-10T1832', '2026-11-10T1832-2', '2026-11-10T1832_garmin']) assert.ok(RIDE_ID.test(id), id);
  for (const id of ['2026-11-10', '../2026-11-10T1832', '2026-11-10T1832/x', '2026-11-10T1832.json']) assert.ok(!RIDE_ID.test(id), id);
});

test('checkDoc: the rodillo-data files\' shapes', () => {
  assert.equal(checkDoc('plan', { days: {} }), null);
  assert.equal(checkDoc('plan', {}), null);
  assert.match(checkDoc('plan', []), /object/);
  assert.match(checkDoc('plan', null), /object/);
  assert.equal(checkDoc('workouts', { version: 1, workouts: [] }), null);
  assert.match(checkDoc('workouts', { version: 1 }), /workouts list/);
  assert.equal(checkDoc('mine', { version: 1, workouts: [], deleted: {} }), null);
  assert.equal(checkDoc('notes', ''), null);
  assert.match(checkDoc('notes', { text: 'x' }), /text/);
});

test('indexJson is the index.json shape, built from stored JSON', () => {
  assert.deepEqual(JSON.parse(indexJson([])), { version: 1, rides: [] });
  assert.deepEqual(JSON.parse(indexJson([{ summary: '{"id":"a"}' }, { summary: '{"id":"b"}' }])), { version: 1, rides: [{ id: 'a' }, { id: 'b' }] });
});

test('powerSummary: buildRide\'s formulas on a small stream', () => {
  const power = Array.from({ length: 120 }, (_, i) => (i < 60 ? 100 : 300));
  const s = powerSummary(power, power.map(() => 150), 200);
  assert.equal(s.durSec, 120);
  assert.equal(s.avgP, 200);
  assert.equal(s.kj, 24);
  assert.equal(s.bests[60], 300);
  assert.equal(s.bests[5], 300);
  assert.equal(s.zones.reduce((a, b) => a + b, 0), 120);
  assert.equal(s.tss, Math.round((120 / 3600) * (s.np / 200) ** 2 * 100));
  assert.equal(s.ef, Math.round((s.np / 150) * 100) / 100);
  assert.equal(powerSummary(power, undefined, 200).ef, null, 'no heart rate: no EF');
  assert.equal(powerSummary(power, power.map(() => 0), 200).ef, null);
});

test('checkRide and prepareRides: what a save accepts, all or nothing', () => {
  const good = { summary: { id: '2026-11-10T1832', start: '2026-11-10T18:32:00.000Z', name: 'R', ftp: 200, tss: 5 }, streams: { power: [100, 200, 300], hr: [0, 120, 130] } };
  assert.equal(checkRide(good), null);
  const why = (patch) => checkRide({ ...good, summary: { ...good.summary, ...patch.summary }, streams: patch.streams ?? good.streams });
  assert.match(why({ summary: { id: 'x' } }), /summary.id/);
  assert.match(why({ summary: { start: 'x' } }), /summary.start/);
  assert.match(why({ summary: { name: 'x'.repeat(201) } }), /name/);
  assert.match(why({ summary: { ftp: 20 } }), /ftp/);
  assert.match(why({ summary: {}, streams: { power: [] } }), /1 to/);
  assert.match(why({ summary: {}, streams: { power: [NaN] } }), /watts/);
  assert.match(why({ summary: {}, streams: { power: [6000] } }), /watts/);
  assert.match(checkRide({ summary: { ...good.summary, tss: undefined }, streams: {} }), /without power needs summary.tss/);
  assert.equal(checkRide({ summary: { ...good.summary, ftp: undefined }, streams: {} }), null, 'heart-rate only: no FTP needed');
  assert.match(checkRide([]), /object/);
  assert.match(checkRide({ summary: good.summary, streams: [] }), /streams/);

  const hrOnly = serverSummary(/** @type {any} */ ({ summary: { ...good.summary, np: 123, zones: [1], tss: 33 }, streams: { hr: [1] } }));
  assert.deepEqual([hrOnly.np, hrOnly.zones, hrOnly.bests, hrOnly.tss, hrOnly.tssFrom], [null, null, {}, 33, 'hr']);

  const ok = prepareRides(JSON.stringify({ rides: [good] }));
  assert.ok('rides' in ok);
  const [r] = ok.rides;
  assert.deepEqual([r.id, r.startedAt, r.durationS], [good.summary.id, Date.parse(good.summary.start), 3]);
  assert.equal(JSON.parse(r.file).summary.avgP, 200, 'the stored file carries the server summary');
  assert.deepEqual(JSON.parse(r.summary), JSON.parse(r.file).summary);
  const tiny = { ...LIMITS, batchRides: 2, batchBytes: 500, rideBytes: 400 };
  assert.equal(prepareRides(JSON.stringify({ rides: [good, good, good] }), tiny).status, 413);
  assert.equal(prepareRides(JSON.stringify({ rides: [good, { ...good, summary: { ...good.summary, id: '2026-11-10T1833' }, pad: 'x'.repeat(300) }] }), tiny).status, 413);
  const big = { ...good, pad: 'x'.repeat(500) };
  assert.deepEqual(prepareRides(JSON.stringify({ rides: [big] }), tiny), { status: 413, error: 'too_large', at: 0, why: 'a ride file is at most 400 characters' });
  assert.equal(prepareRides('{', tiny).error, 'bad_request');
});

test('readBody: the body up to max bytes, null past it', async () => {
  const req = (body, headers = {}) => new Request('https://x.example/', { method: 'POST', body, headers });
  assert.equal(await readBody(req('héllo'), 6), 'héllo', 'max counts bytes: é is two');
  assert.equal(await readBody(req('héllo'), 5), null);
  assert.equal(await readBody(req('x'.repeat(100)), 10), null, 'well past max: stops reading');
  assert.equal(await readBody(new Request('https://x.example/'), 10), '');
});

// ------------------------------------------------------------------ accounts: delete, pause, the riders list (session 6)

test('ownKeys: only objects under "<user id>/", never another id that starts the same', () => {
  const keys = ['abc/rides/1.json', 'abc/garage/x.webp', 'abc2/rides/1.json', 'ab/rides/1.json', 'abc', 'abc/', 'x/abc/rides/1.json'];
  assert.deepEqual(ownKeys(keys, 'abc'), ['abc/rides/1.json', 'abc/garage/x.webp']);
  assert.deepEqual(ownKeys(keys, 'abc2'), ['abc2/rides/1.json']);
  assert.deepEqual(ownKeys(keys, ''), [], 'no id: nothing (never the whole bucket)');
  assert.deepEqual(ownKeys(keys, 'a/b'), []);
  assert.deepEqual(ownKeys(/** @type {any} */ ([null, 7, 'abc/x']), 'abc'), ['abc/x']);
});

test('deleteSql: every statement is scoped to the one user id, invites keep their row', () => {
  const sql = deleteSql();
  assert.ok(sql.every((s) => /\?1/.test(s) && !/\?2/.test(s)), 'one parameter: the user id');
  assert.ok(sql.every((s) => /WHERE/.test(s)), 'no statement without a WHERE');
  assert.match(sql[0], /^UPDATE invites SET used_by = NULL WHERE used_by = \?1$/);
  assert.ok(!sql.some((s) => /DELETE FROM invites/.test(s)), 'used invites stay as a record');
  for (const t of ['rides', 'docs', 'session', 'account', '"user"']) assert.ok(sql.some((s) => s.startsWith(`DELETE FROM ${t} `)), t);
  assert.match(sql.at(-1), /^DELETE FROM "user"/, 'the user row last');
});

test('refuseTarget: no such rider, the admin\'s own account, any admin account', () => {
  assert.deepEqual(refuseTarget(null, 'a'), { status: 404, error: 'not_found' });
  assert.deepEqual(refuseTarget({ id: 'a', role: 'admin' }, 'a'), { status: 409, error: 'self' });
  assert.deepEqual(refuseTarget({ id: 'b', role: 'admin' }, 'a'), { status: 409, error: 'admin_account' });
  assert.equal(refuseTarget({ id: 'b', role: 'rider' }, 'a'), null);
});

test('toRider and toMs: the riders list from D1\'s mixed date formats', () => {
  assert.equal(toMs(null), null);
  assert.equal(toMs(''), null);
  assert.equal(toMs(1764500000000), 1764500000000);
  assert.equal(toMs('1764500000000'), 1764500000000);
  assert.equal(toMs('2026-11-30T12:00:00.000Z'), Date.parse('2026-11-30T12:00:00.000Z'));
  assert.equal(toMs('nope'), null);
  const r = toRider({ id: 'u1', name: 'Ana', email: 'ana@example.com', role: 'rider', createdAt: '2026-11-29T10:00:00.000Z', pausedAt: null,
    session_at: '2026-11-30T09:00:00.000Z', ride_at: Date.parse('2026-11-30T11:00:00Z'), doc_at: null, rides: 3 });
  assert.deepEqual(r, { id: 'u1', name: 'Ana', email: 'ana@example.com', role: 'rider', joined: Date.parse('2026-11-29T10:00:00Z'), lastActive: Date.parse('2026-11-30T11:00:00Z'), rides: 3, status: 'active', pausedAt: null });
  const p = toRider({ id: 'u2', email: 'b@example.com', role: 'weird', createdAt: 5, pausedAt: 99, rides: null });
  assert.deepEqual([p.status, p.pausedAt, p.role, p.name, p.lastActive, p.rides], ['paused', 99, 'rider', '', null, 0]);
});

test('activeSession: signed out and paused riders are signed out for every route', () => {
  assert.equal(activeSession(null), null);
  assert.equal(activeSession({ user: {} }), null);
  const s = { user: { id: 'u', pausedAt: null } };
  assert.equal(activeSession(s), s);
  assert.equal(activeSession({ user: { id: 'u', pausedAt: 1764500000000 } }), null);
});

test('the paused page: plain words, the contact, a way to another Google account, no error shown', () => {
  const html = pausedPage();
  assert.match(html, /<h1>Your account is paused<\/h1>/);
  assert.match(html, /Contact Agustín at <a href="mailto:agustin.lagoscharme@gmail.com">/);
  // the way out (Agustín's live check: stuck on this page): Continue with Google again, picking another account
  assert.match(html, /<button class="ghost-wide" id="signin" type="button">[\s\S]*Use another Google account<\/span><\/button>/);
  assert.match(html, /<p class="error" id="signin-error" role="alert" hidden><\/p>/, 'no error shown');
  assert.match(html, /<script type="module" src="\/signin.js"><\/script>/);
  assert.doesNotMatch(html, /Continue with Google|\u2014/);
  assert.doesNotMatch(html, /style=/, 'no inline styles (page CSP)');
  const v = signInView({ signin: 'failed', error: 'account_paused' });
  assert.equal(v.title, 'Your account is paused');
  assert.equal(v.error, '');
  assert.equal(joinView({ error: 'account_paused' }).title, 'Your account is paused');
  assert.equal(joinView({ error: 'account_paused' }).google, false);
});

test('/admin riders: the line under a name, the buttons, the count, the typed email, the errors', () => {
  const dates = localDates('UTC');
  const now = Date.parse('2026-11-30T12:00:00Z');
  const r = { id: 'u', name: 'Ana', email: 'Ana@Example.com', role: /** @type {const} */ ('rider'), joined: Date.parse('2026-11-20T12:00:00Z'), lastActive: now - 3 * 86_400_000, rides: 1, status: /** @type {const} */ ('active'), pausedAt: null };
  assert.equal(riderLine(r, now, dates), 'Joined Nov 20. Last active 3 days ago. 1 ride.');
  assert.equal(riderLine({ ...r, status: 'paused', pausedAt: now, rides: 4, lastActive: null }, now, dates), 'Joined Nov 20. Last active never. 4 rides. Paused Nov 30.');
  assert.equal(ago(now - 1000, now, dates), 'today');
  assert.equal(ago(now - 86_400_000, now, dates), 'yesterday');
  assert.equal(ago(now - 20 * 86_400_000, now, dates), 'Nov 10');
  assert.deepEqual(riderActions(r), ['pause', 'delete']);
  assert.deepEqual(riderActions({ ...r, status: 'paused' }), ['resume', 'delete']);
  assert.deepEqual(riderActions({ ...r, role: 'admin' }), [], 'nothing for an admin account, the admin\'s own included');
  assert.equal(RIDER_LABEL.paused, 'Paused');
  assert.equal(riderCount([]), '');
  assert.equal(riderCount([r, { ...r, role: 'admin' }]), '1 rider');
  assert.equal(riderCount([r, { ...r, status: 'paused' }]), '2 riders, 1 paused');
  assert.ok(emailConfirms(' ana@example.COM ', r));
  assert.ok(!emailConfirms('ana@example.co', r) && !emailConfirms('', r));
  assert.match(riderError('self'), /your own account/);
  assert.match(riderError('admin_account'), /admin account/);
  assert.match(riderError('confirm'), /email doesn't match/);
  assert.match(riderError('not_found', 404), /gone/);
  assert.match(errorText('not_found', 404), /Something went wrong \(404\)/, 'invites keep their own words');
});
