// Pure parts: invite code format and the /join page's words. No Worker needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALPHABET, CODE_LENGTH, inviteState, newCode, normalizeCode, normalizeEmail } from '../src/invites.js';
import { joinView } from '../public/join-messages.js';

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
  const files = ['public/join.html', 'public/join-messages.js', 'public/join.js', 'src/auth.js', 'src/index.js', 'src/invites.js', 'README.md'];
  for (const f of files) assert.ok(!fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').includes(String.fromCharCode(0x2014)), f);
});
