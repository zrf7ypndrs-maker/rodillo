// The invite gate end to end, on the real Worker bundle in workerd (test/harness.mjs): local D1, fake Google.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { BASE, Jar, startWorker } from './harness.mjs';
import { MAX_FAILED, createInvite } from '../src/invites.js';
import { schemaDrift } from '../tools/auth-schema.mjs';

/** @type {Awaited<ReturnType<typeof startWorker>>} */
let w;
before(async () => { w = await startWorker(); });
after(async () => { await w?.dispose(); });

let n = 0;
/** A Google profile no other test uses, and a client address of its own (the attempt limit is per address). */
const person = (email, extra = {}) => ({ sub: `g-${++n}`, email: email ?? `rider${n}@example.com`, ...extra });
const ipOf = () => `192.0.2.${++n % 250}`;
const invite = (o = {}) => createInvite(w.db, { createdBy: 'admin', ...o });
const row = async (code) => w.db.prepare('SELECT * FROM invites WHERE code = ?1').bind(code).first();
const users = async (email) => (await w.db.prepare('SELECT * FROM "user" WHERE email = ?1').bind(email).all()).results;

test('migrations match what Better Auth expects for these options', async () => {
  assert.deepEqual(await schemaDrift(), []);
});

test('valid invite: a new Google account joins, and the invite is used up by that account', async () => {
  const inv = await invite();
  const p = person('Ana.Join@Example.com');
  const r = await w.signIn({ code: inv.code, profile: p, ip: ipOf() });
  assert.equal(r.error, null, `joined (got ${r.location})`);
  assert.equal(r.location.pathname + r.location.search, '/join?done=1');
  assert.equal(r.session?.user?.email, 'ana.join@example.com');
  const used = await row(inv.code);
  assert.equal(used.used_by, r.session.user.id, 'used_by is the new account');
  assert.ok(used.used_at > 0);
  const acct = await w.db.prepare('SELECT * FROM account WHERE userId = ?1').bind(r.session.user.id).first();
  assert.equal(acct.providerId, 'google');
  assert.equal(acct.accountId, p.sub);
  assert.deepEqual([acct.accessToken, acct.refreshToken, acct.idToken], [null, null, null], 'Google tokens are not kept');
});

test('Google is asked for email and profile only, with the right redirect', async () => {
  const inv = await invite();
  const s = await w.startGoogle({ code: inv.code, jar: new Jar(), ip: ipOf() });
  assert.equal(s.url.origin + s.url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.deepEqual(s.url.searchParams.get('scope').split(' ').sort(), ['email', 'openid', 'profile']);
  assert.equal(s.url.searchParams.get('redirect_uri'), `${BASE}/api/auth/callback/google`);
  assert.equal(s.url.searchParams.get('prompt'), 'select_account');
});

test('no code: a new account is refused and nothing is created', async () => {
  const p = person();
  const r = await w.signIn({ profile: p, ip: ipOf() });
  assert.equal(r.error, 'invite_missing');
  assert.equal(r.location.pathname, '/join');
  assert.equal(r.session, null);
  assert.deepEqual(await users(p.email), []);
  const accounts = await w.db.prepare('SELECT COUNT(*) AS n FROM account WHERE accountId = ?1').bind(p.sub).first();
  assert.equal(accounts.n, 0);
});

test('reused code: refused before Google, and again if it was used while the rider was at Google', async () => {
  const inv = await invite();
  assert.equal((await w.signIn({ code: inv.code, profile: person(), ip: ipOf() })).error, null);
  const again = await w.signIn({ code: inv.code, profile: person(), ip: ipOf() });
  assert.equal(again.refused, 'invite_used');
  assert.equal(again.status, 403);

  const inv2 = await invite();
  const jar = new Jar();
  const ip = ipOf();
  const slow = await w.startGoogle({ code: inv2.code, jar, ip }); // passes the check, then waits at Google
  assert.ok(slow.url);
  assert.equal((await w.signIn({ code: inv2.code, profile: person(), ip: ipOf() })).error, null);
  const late = await w.finishGoogle({ url: slow.url, jar, ip, profile: person() });
  assert.equal(late.error, 'invite_used');
  assert.equal(late.location.searchParams.get('code'), inv2.code, 'back on /join with the code, to show why');
});

test('two sign-ups racing for one code: exactly one gets an account', async () => {
  const inv = await invite();
  const riders = await Promise.all([0, 1, 2].map(async () => {
    const jar = new Jar();
    const ip = ipOf();
    const s = await w.startGoogle({ code: inv.code, jar, ip });
    return { jar, ip, url: s.url, profile: person() };
  }));
  assert.ok(riders.every((r) => r.url), 'all three passed the check before anyone finished');
  const ends = await Promise.all(riders.map((r) => w.finishGoogle(r)));
  const won = ends.filter((e) => e.error === null);
  assert.equal(won.length, 1, JSON.stringify(ends.map((e) => e.error)));
  assert.deepEqual(ends.filter((e) => e.error).map((e) => e.error), ['invite_used', 'invite_used']);
  const winners = await Promise.all(riders.map((r) => users(r.profile.email)));
  assert.equal(winners.flat().length, 1, 'one user row');
  assert.equal((await row(inv.code)).used_by, winners.flat()[0].id);
});

test('expired code: refused before Google, and if it expires while the rider is at Google', async () => {
  const old = await invite({ now: Date.now() - 15 * 86_400_000 });
  const r = await w.signIn({ code: old.code, profile: person(), ip: ipOf() });
  assert.equal(r.refused, 'invite_expired');

  const inv = await invite();
  const jar = new Jar();
  const ip = ipOf();
  const s = await w.startGoogle({ code: inv.code, jar, ip });
  await w.db.prepare('UPDATE invites SET expires_at = ?1 WHERE code = ?2').bind(Date.now() - 1, inv.code).run();
  const p = person();
  const end = await w.finishGoogle({ url: s.url, jar, ip, profile: p });
  assert.equal(end.error, 'invite_expired');
  assert.deepEqual(await users(p.email), []);
  assert.equal((await row(inv.code)).used_at, null);
});

test('revoked code is refused', async () => {
  const inv = await invite();
  await w.db.prepare('UPDATE invites SET revoked_at = ?1 WHERE code = ?2').bind(Date.now(), inv.code).run();
  assert.equal((await w.signIn({ code: inv.code, profile: person(), ip: ipOf() })).refused, 'invite_revoked');
});

test('wrong email: refused after Google, the invite stays unused, and the right account can still join', async () => {
  const inv = await invite({ email: 'Invited@Example.com' });
  const check = await (await w.request(`/api/invite?code=${inv.code}`, { ip: ipOf() })).json();
  assert.deepEqual(check, { status: 'ok', bound: true });

  const wrong = person('someone.else@example.com');
  const r = await w.signIn({ code: inv.code, profile: wrong, ip: ipOf() });
  assert.equal(r.error, 'invite_wrong_email');
  assert.deepEqual(await users(wrong.email), []);
  assert.equal((await row(inv.code)).used_at, null);

  const unverified = person('invited@example.com', { email_verified: false });
  assert.equal((await w.signIn({ code: inv.code, profile: unverified, ip: ipOf() })).error, 'invite_wrong_email', 'unverified Google address');

  const right = await w.signIn({ code: inv.code, profile: person('invited@example.com'), ip: ipOf() });
  assert.equal(right.error, null);
  assert.equal(right.session.user.email, 'invited@example.com');
});

test('existing rider signs in with no code, gets the same account, and uses up no invite', async () => {
  const inv = await invite();
  const p = person();
  const first = await w.signIn({ code: inv.code, profile: p, ip: ipOf() });
  const spare = await invite();
  const again = await w.signIn({ profile: p, ip: ipOf() }); // new browser, no code
  assert.equal(again.error, null);
  assert.equal(again.session.user.id, first.session.user.id);
  const withCode = await w.signIn({ code: spare.code, profile: p, ip: ipOf() }); // follows a fresh invite link anyway
  assert.equal(withCode.session.user.id, first.session.user.id);
  assert.equal((await row(spare.code)).used_at, null, 'the spare invite is still free');
  assert.equal((await users(p.email)).length, 1);
});

test(`failed code attempts: ${MAX_FAILED} wrong codes per address per hour, then even a good code waits`, async () => {
  const ip = '198.51.100.77';
  const good = await invite();
  for (let i = 0; i < MAX_FAILED; i++) {
    const r = await w.request(`/api/invite?code=ZZZZ-ZZZ${'23456789AB'[i]}`, { ip });
    assert.equal((await r.json()).status, 'unknown');
  }
  const blocked = await w.request(`/api/invite?code=${good.code}`, { ip });
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json()).status, 'too_many');
  const start = await w.startGoogle({ code: good.code, jar: new Jar(), ip });
  assert.equal(start.refused, 'invite_too_many', 'the sign-in start is limited too');
  const other = await (await w.request(`/api/invite?code=${good.code}`, { ip: '198.51.100.78' })).json();
  assert.equal(other.status, 'ok', 'another address is not affected');
  const keys = await w.db.prepare('SELECT key FROM invite_attempts').all();
  assert.ok(keys.results.every((k) => /^[0-9a-f]{32}$/.test(k.key)), 'addresses are stored hashed');
});

test('a failed claim after Google counts as a failed attempt', async () => {
  const ip = '198.51.100.90';
  const inv = await invite({ email: 'only.me@example.com' });
  const before = (await w.db.prepare('SELECT COUNT(*) AS n FROM invite_attempts').first()).n;
  await w.signIn({ code: inv.code, profile: person(), ip });
  const afterN = (await w.db.prepare('SELECT COUNT(*) AS n FROM invite_attempts').first()).n;
  assert.equal(afterN, before + 1);
});

test('/api/invite answers for missing and malformed codes; a missing code is not a failed attempt', async () => {
  const ip = '198.51.100.120';
  assert.deepEqual(await (await w.request('/api/invite', { ip })).json(), { status: 'missing', bound: false });
  assert.deepEqual(await (await w.request('/api/invite?code=hello', { ip })).json(), { status: 'unknown', bound: false });
  const inv = await invite();
  const typed = inv.code.toLowerCase().replace('-', ' ');
  assert.deepEqual(await (await w.request(`/api/invite?code=${encodeURIComponent(typed)}`, { ip })).json(), { status: 'ok', bound: false });
});

test('/join is served in the Rodillo look, with its font and script', async () => {
  const page = await w.request('/join?code=K7M2-QX9P');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Archivo/);
  assert.match(html, /--paper/);
  for (const p of ['/join.js', '/join-messages.js', '/fonts/archivo.woff2', '/icons/pin.svg']) {
    assert.equal((await w.request(p)).status, 200, p);
  }
  assert.equal((await w.request('/api/nope')).status, 404);
  assert.deepEqual(await (await w.request('/api/health')).json(), { ok: true, missing: [] });
});

test('before the secrets are added the Worker still starts, and says what is missing', async () => {
  const bare = await startWorker({ secrets: false });
  try {
    assert.deepEqual(await (await bare.request('/api/health')).json(), { ok: true, missing: ['BETTER_AUTH_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] });
    const r = await bare.request('/api/auth/get-session');
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error, 'not_configured');
    assert.equal((await bare.request('/join')).status, 200);
  } finally {
    await bare.dispose();
  }
});
