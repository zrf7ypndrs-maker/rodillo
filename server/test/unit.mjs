// Pure parts: invite code format and the /join page's words. No Worker needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALPHABET, CODE_LENGTH, inviteState, newCode, normalizeCode, normalizeEmail } from '../src/invites.js';
import { joinView } from '../public/join-messages.js';
import { createInput, listState, refuseRequest } from '../src/admin.js';
import { actionsFor, countLine, detailLine, errorText, expiresIn, localDates, shareData, shareText } from '../public/admin-view.js';
import { escapeHtml, notAllowedPage } from '../src/pages.js';
import { migrationsSql } from '../tools/auth-schema.mjs';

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
});

test('nothing written for Agustín has an em dash', async () => {
  const fs = await import('node:fs');
  const files = ['public/join.html', 'public/join-messages.js', 'public/join.js', 'public/admin.js', 'public/admin-view.js', 'public/admin.css', 'src/auth.js', 'src/index.js', 'src/invites.js', 'src/admin.js', 'src/pages.js', 'tools/site.mjs', 'migrations/0004_roles.sql', 'README.md'];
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
