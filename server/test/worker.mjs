// The Worker end to end, on the real bundle in workerd (test/harness.mjs): local D1 and R2, fake Google. The invite
// gate (session 1), admin (session 2), the data API (session 3), bike photos and the app's API client (session 4).
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { betterAuth } from 'better-auth';
import { BASE, Jar, STAMP, TEST_ENV, WORKERS_DEV, startWorker } from './harness.mjs';
import { MAX_FAILED, createInvite } from '../src/invites.js';
import { authOptions } from '../src/auth.js';
import { dataApi, photoFrom } from '../src/data.js';
import { adminApi } from '../src/admin.js';
import { activeSession } from '../src/riders.js';
import { LIMITS } from '../src/limits.js';
import { prepareRides } from '../src/summary.js';
import { schemaDrift } from '../tools/auth-schema.mjs';
import { buildRide } from '../../js/stats.js';
import { ApiSync, PLAN_PATH, MINE_PATH } from '../../js/api-sync.js';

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
  assert.equal(r.location.pathname + r.location.search, '/?signin=done');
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
  for (const p of ['/join.js', '/join-messages.js', '/fonts/archivo.woff2', '/icons/pin.svg', '/admin.js', '/admin-view.js', '/admin.css']) {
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
    assert.equal((await bare.request('/')).status, 503, 'the app needs the session check, so the secrets');
    assert.equal((await bare.request('/privacy')).status, 200, 'static files load without secrets');
    assert.equal((await bare.request('/admin')).status, 503);
  } finally {
    await bare.dispose();
  }
});

// ------------------------------------------------------------------ admin role and invite admin (session 2)

/** A signed-in account with this role (signs up with a fresh invite, then sets the role in D1 like the console). */
async function account(role) {
  const inv = await invite();
  const p = person();
  const r = await w.signIn({ code: inv.code, profile: p, ip: ipOf() });
  assert.equal(r.error, null);
  if (role === 'admin') await w.db.prepare('UPDATE "user" SET role = \'admin\' WHERE id = ?1').bind(r.session.user.id).run();
  return { jar: r.jar, id: r.session.user.id, email: p.email, profile: p };
}

/** POST to an admin endpoint the way /admin does (same origin, JSON). */
async function admin(path, { jar, body = {}, origin = BASE, headers = {}, method = 'POST' } = {}) {
  const res = await w.request(`/api/admin/${path}`, {
    method, jar, headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}), ...headers },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}

test('a new account is a rider; the role is not something sign-in or a profile update can set', async () => {
  const rider = await account('rider');
  assert.equal((await w.db.prepare('SELECT role FROM "user" WHERE id = ?1').bind(rider.id).first()).role, 'rider');
  const upd = await w.request('/api/auth/update-user', {
    method: 'POST', jar: rider.jar, headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ role: 'admin', name: 'x' }),
  });
  assert.ok(upd.status < 500, `update-user answered ${upd.status}`);
  assert.equal((await w.db.prepare('SELECT role FROM "user" WHERE id = ?1').bind(rider.id).first()).role, 'rider');
  await assert.rejects(w.db.prepare('UPDATE "user" SET role = \'owner\' WHERE id = ?1').bind(rider.id).run(), /CHECK/, 'only admin or rider');
});

test('admin creates, lists and revokes invites', async () => {
  const a = await account('admin');
  const made = await admin('invites/create', { jar: a.jar, body: { email: ' Friend@Example.com ', days: 7 } });
  assert.equal(made.status, 200);
  const inv = made.body.invite;
  assert.match(inv.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.equal(inv.link, `${BASE}/join?code=${inv.code}`);
  assert.equal(inv.email, 'friend@example.com');
  assert.equal(inv.state, 'unused');
  assert.ok(Math.abs(inv.expires_at - inv.created_at - 7 * 86_400_000) < 1000);
  assert.equal((await row(inv.code)).created_by, a.id, 'created_by is the admin account');

  const plain = (await admin('invites/create', { jar: a.jar })).body.invite;
  assert.equal(plain.email, null);
  assert.ok(Math.abs(plain.expires_at - plain.created_at - 14 * 86_400_000) < 1000, '14 days by default');

  // used, expired and revoked all show up with their state; used shows who
  const joiner = person('joiner@example.com');
  assert.equal((await w.signIn({ code: plain.code, profile: joiner, ip: ipOf() })).error, null);
  const old = await invite({ now: Date.now() - 20 * 86_400_000 });
  const gone = (await admin('invites/create', { jar: a.jar })).body.invite;
  const rv = await admin('invites/revoke', { jar: a.jar, body: { code: gone.code.toLowerCase() } });
  assert.equal(rv.status, 200);
  assert.equal(rv.body.invite.state, 'revoked');

  const list = await admin('invites', { jar: a.jar });
  assert.equal(list.status, 200);
  const by = Object.fromEntries(list.body.invites.map((i) => [i.code, i]));
  assert.equal(by[inv.code].state, 'unused');
  assert.equal(by[plain.code].state, 'used');
  assert.equal(by[plain.code].used_by_email, 'joiner@example.com');
  assert.ok(by[plain.code].used_at > 0);
  assert.equal(by[old.code].state, 'expired');
  assert.equal(by[gone.code].state, 'revoked');
  const times = list.body.invites.map((i) => i.created_at);
  assert.deepEqual(times, [...times].sort((x, y) => y - x), 'newest first');

  const usedRevoke = await admin('invites/revoke', { jar: a.jar, body: { code: plain.code } });
  assert.deepEqual([usedRevoke.status, usedRevoke.body], [409, { error: 'not_revocable', state: 'used' }], 'a used invite stays used');
  assert.equal((await admin('invites/revoke', { jar: a.jar, body: { code: 'ZZZZ-ZZZZ' } })).status, 404);
  assert.equal((await admin('invites/create', { jar: a.jar, body: { email: 'nope' } })).body.error, 'bad_email');
  assert.equal((await admin('invites/create', { jar: a.jar, body: { days: 31 } })).body.error, 'bad_days');
  assert.equal((await admin('invites/create', { jar: a.jar, body: { days: 0 } })).status, 400);
});

test('a revoked code cannot be used, before or after Google', async () => {
  const a = await account('admin');
  const inv = (await admin('invites/create', { jar: a.jar })).body.invite;
  assert.equal((await admin('invites/revoke', { jar: a.jar, body: { code: inv.code } })).status, 200);
  const check = await (await w.request(`/api/invite?code=${inv.code}`, { ip: ipOf() })).json();
  assert.equal(check.status, 'revoked');
  const p = person();
  assert.equal((await w.signIn({ code: inv.code, profile: p, ip: ipOf() })).refused, 'invite_revoked');
  assert.deepEqual(await users(p.email), []);

  const late = (await admin('invites/create', { jar: a.jar })).body.invite; // revoked while the rider is at Google
  const jar = new Jar();
  const ip = ipOf();
  const s = await w.startGoogle({ code: late.code, jar, ip });
  assert.ok(s.url);
  assert.equal((await admin('invites/revoke', { jar: a.jar, body: { code: late.code } })).status, 200);
  const q = person();
  assert.equal((await w.finishGoogle({ url: s.url, jar, ip, profile: q })).error, 'invite_revoked');
  assert.deepEqual(await users(q.email), []);
});

test('riders and signed-out visitors are refused by every admin endpoint, and nothing changes', async () => {
  const rider = await account('rider');
  const before = (await w.db.prepare('SELECT COUNT(*) AS n FROM invites').first()).n;
  const spare = await invite();
  for (const path of ['invites', 'invites/create', 'invites/revoke']) {
    const body = { code: spare.code };
    assert.deepEqual(await admin(path, { jar: rider.jar, body }), { status: 403, body: { error: 'not_admin' } }, `rider ${path}`);
    assert.deepEqual(await admin(path, { body }), { status: 401, body: { error: 'signed_out' } }, `signed out ${path}`);
    assert.deepEqual(await admin(path, { jar: new Jar(), body, headers: { cookie: 'better-auth.session_token=forged.value' } }), { status: 401, body: { error: 'signed_out' } }, `forged cookie ${path}`);
  }
  assert.equal((await w.db.prepare('SELECT COUNT(*) AS n FROM invites').first()).n, before + 1, 'no invite created');
  assert.equal((await row(spare.code)).revoked_at, null, 'nothing revoked');

  // demoted in the console: refused on the very next request
  const a = await account('admin');
  assert.equal((await admin('invites', { jar: a.jar })).status, 200);
  await w.db.prepare('UPDATE "user" SET role = \'rider\' WHERE id = ?1').bind(a.id).run();
  assert.equal((await admin('invites', { jar: a.jar })).status, 403);
});

test('admin endpoints accept only same-origin JSON POSTs, even from the admin', async () => {
  const a = await account('admin');
  const before = (await w.db.prepare('SELECT COUNT(*) AS n FROM invites').first()).n;
  const tries = [
    [{ origin: 'https://evil.example' }, 403, 'cross_origin'],
    [{ origin: null }, 403, 'cross_origin'],
    [{ headers: { 'sec-fetch-site': 'cross-site' } }, 403, 'cross_origin'],
    [{ headers: { 'sec-fetch-site': 'same-site' } }, 403, 'cross_origin'],
    [{ headers: { 'content-type': 'application/x-www-form-urlencoded' } }, 415, 'json_only'],
    [{ headers: { 'content-type': 'text/plain' } }, 415, 'json_only'],
    [{ method: 'GET' }, 405, 'post_only'],
  ];
  for (const [o, status, error] of tries) {
    assert.deepEqual(await admin('invites/create', { jar: a.jar, ...o }), { status, body: { error } }, JSON.stringify(o));
  }
  assert.equal((await w.db.prepare('SELECT COUNT(*) AS n FROM invites').first()).n, before, 'no invite created');
  assert.equal((await admin('invites/create', { jar: a.jar, headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
  assert.equal((await admin('nope', { jar: a.jar })).status, 404);
});

test('/admin: the admin page for the admin, a plain not-allowed page for everyone else', async () => {
  const a = await account('admin');
  const page = await w.request('/admin', { jar: a.jar });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /data-page="admin"/);
  assert.match(html, /Create invite/);
  assert.match(html, /src="\/admin\.js"/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await w.request('/admin/', { jar: a.jar })).status, 200);

  const rider = await account('rider');
  const no = await w.request('/admin', { jar: rider.jar });
  assert.equal(no.status, 403);
  const noHtml = await no.text();
  assert.match(noHtml, /Not allowed/);
  assert.doesNotMatch(noHtml, /Create invite|admin\.js/);
  assert.match(noHtml, new RegExp(rider.email.replace('.', '\\.')));

  const out = await w.request('/admin');
  assert.equal(out.status, 401);
  const outHtml = await out.text();
  assert.match(outHtml, /data-page="signin"/);
  assert.match(outHtml, /Continue with Google/);
  assert.doesNotMatch(outHtml, /Create invite/);
  assert.equal((await w.request('/admin', { method: 'POST' })).status, 405);
});

/** The sign-in page's marks: the words and the button, and none of the app. @param {string} html */
const isSignInPage = (html) => /Rodillo is invite-only/.test(html) && /Continue with Google/.test(html) && /src="\/signin\.js"/.test(html)
  && !/js\/app\.js/.test(html) && !/Demo mode/.test(html);

test('signed out, the root and /index.html get only the sign-in page: no app screens, no demo', async () => {
  for (const p of ['/', '/index.html', '/index', '/?signin=failed&error=invite_missing', '/?signin=done']) {
    const res = await w.request(p);
    assert.equal(res.status, 200, p);
    assert.match(res.headers.get('content-type'), /text\/html/, p);
    assert.equal(res.headers.get('cache-control'), 'no-store', p);
    assert.ok(isSignInPage(await res.text()), p);
  }
  const forged = await w.request('/', { headers: { cookie: 'better-auth.session_token=forged.value' } });
  assert.ok(isSignInPage(await forged.text()), 'a forged cookie is signed out');
  assert.equal((await w.request('/', { method: 'POST' })).status, 405);
  for (const p of ['/signin.js', '/signin-view.js', '/admin.css', '/icons/pin.svg', '/icons/icon-192.png', '/fonts/archivo.woff2']) assert.equal((await w.request(p)).status, 200, p);
  // launch session 8: it's the public home page Google's brand verification needs (what Rodillo is, Google's use,
  // the consent screen's privacy link, a contact), with no rider data and no session needed
  const home = await (await w.request('/')).text();
  for (const want of [/indoor cycling app/, /What Google sign-in is for/, /href="https:\/\/rodillo\.app\/privacy"/, /mailto:agustin\.lagoscharme@gmail\.com/]) assert.match(home, want);
  // the privacy page stays public: Google's consent screen links to it
  const privacy = await w.request('/privacy');
  assert.equal(privacy.status, 200);
  const text = await privacy.text();
  assert.match(text, /Privacy/);
  // launch session 6: the page for the new app, in plain words (what, where, who, no selling, the two services,
  // export and delete, the admin's pause and delete, the contact, the spot session 9 fills)
  for (const want of [/Cloudflare D1/, /Cloudflare R2/, /technical access/, /isn't sold/, /no ads/, /<b>Google<\/b>, for signing in, and <b>Cloudflare<\/b>/,
    /Export my data/, /Delete my account/, /can pause an account/, /agustin\.lagoscharme@gmail\.com/, /id="ai"/, /https:\/\/rodillo\.app\/mcp/, /Your chats stay with your AI provider/, /Settings &gt; Account &gt; AI assistants &gt; Disconnect/]) assert.match(text, want);
  assert.doesNotMatch(text, /Claude|ChatGPT|Gemini/, 'no AI product named (Agustín, Dec 1)');
  assert.doesNotMatch(text, /GitHub|WHOOP|used by its author only|legal advice|\u2014/);
  // /join and /api keep working signed out; the old WHOOP page (GitHub only) isn't on this address
  assert.match(await (await w.request('/join')).text(), /Join Rodillo/);
  assert.equal((await w.request('/api/me')).status, 401);
  assert.equal((await w.request('/whoop.html')).status, 404);
});

test('wrangler.toml sends exactly the app pages, then /join and /privacy, to the Worker first', async () => {
  const { WORKER_FIRST, APP_PAGES } = await import('../src/pages.js');
  const { runWorkerFirst } = await import('./harness.mjs');
  assert.deepEqual(runWorkerFirst(), WORKER_FIRST);
  assert.deepEqual(WORKER_FIRST.slice(0, APP_PAGES.length), APP_PAGES);
});

// ------------------------------------------------------------------ rodillo.app, the one address (session 7)

test('wrangler.toml: rodillo.app is the custom domain and BETTER_AUTH_URL; workers.dev stays on to redirect', async () => {
  const toml = fs.readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.match(toml, /^routes = \[\{ pattern = "rodillo\.app", custom_domain = true \}\]$/m);
  assert.match(toml, /^BETTER_AUTH_URL = "https:\/\/rodillo\.app"$/m);
  assert.match(toml, /^workers_dev = true$/m);
  assert.equal(BASE, 'https://rodillo.app', 'the tests run on the real address');
});

test('canonicalUrl: another host goes to the same path and query on rodillo.app; rodillo.app itself stays', async () => {
  const { canonicalUrl } = await import('../src/pages.js');
  assert.equal(canonicalUrl(`${WORKERS_DEV}/join?code=AB12-CD34`, BASE), 'https://rodillo.app/join?code=AB12-CD34');
  assert.equal(canonicalUrl(`${WORKERS_DEV}/`, BASE), 'https://rodillo.app/');
  assert.equal(canonicalUrl(`${BASE}/admin`, BASE), null);
  assert.equal(canonicalUrl(`${BASE}/`, undefined), null, 'no BETTER_AUTH_URL yet: nothing to send anyone to');
});

test('workers.dev: every page and API call that reaches the Worker is sent to rodillo.app, method kept, never cached', async () => {
  const a = await account('rider');
  for (const p of ['/', '/index.html', '/join?code=AB12-CD34', '/privacy', '/admin', '/api/me', '/api/health']) {
    const res = await w.request(`${WORKERS_DEV}${p}`, { jar: a.jar });
    assert.equal(res.status, 307, p);
    assert.equal(res.headers.get('location'), `https://rodillo.app${p}`, p);
    assert.equal(res.headers.get('cache-control'), 'no-store', p);
    assert.equal(res.headers.get('set-cookie'), null, `${p}: no cookie is set on workers.dev`);
  }
  // a write goes there with its method (307), before the session or the body is looked at
  const post = await w.request(`${WORKERS_DEV}/api/plan`, { method: 'POST', jar: a.jar, headers: { 'content-type': 'application/json', origin: WORKERS_DEV }, body: '{"version":0,"doc":{}}' });
  assert.deepEqual([post.status, post.headers.get('location')], [307, 'https://rodillo.app/api/plan']);
  assert.equal((await w.db.prepare('SELECT COUNT(*) AS n FROM docs WHERE user_id = ?1').bind(a.id).first()).n, 0);
  // on rodillo.app the public pages are the static files, served as before, with no session needed
  const join = await w.request('/join?code=AB12-CD34');
  assert.equal(join.status, 200);
  assert.match(await join.text(), /join\.js/);
  const priv = await w.request('/privacy');
  assert.equal(priv.status, 200);
  assert.match(await priv.text(), /Rodillo/);
});

test('a revoked or expired session gets the sign-in page again', async () => {
  const a = await account('rider');
  assert.ok(!isSignInPage(await (await w.request('/', { jar: a.jar })).text()), 'signed in: the app');
  const kept = a.jar.header();
  // revoked: signing out deletes the session; the old cookie no longer opens the app
  const out = await w.request('/api/auth/sign-out', { method: 'POST', jar: a.jar, headers: { 'content-type': 'application/json', origin: BASE }, body: '{}' });
  assert.equal(out.status, 200);
  assert.ok(isSignInPage(await (await w.request('/', { headers: { cookie: kept } })).text()), 'revoked');
  // expired: the session row is past its expiry
  const b = await account('rider');
  assert.ok(!isSignInPage(await (await w.request('/', { jar: b.jar })).text()));
  await w.db.prepare('UPDATE session SET expiresAt = ?1 WHERE userId = ?2').bind(new Date(Date.now() - 60_000).toISOString(), b.id).run();
  assert.ok(isSignInPage(await (await w.request('/', { jar: b.jar })).text()), 'expired');
});

test('signed in, the app is served at the root with one build stamp, next to /join, /admin and /api/auth', async () => {
  const a = await account('rider');
  const root = await w.request('/', { jar: a.jar });
  assert.equal(root.headers.get('cache-control'), 'private, no-cache', 'never kept by a shared cache');
  assert.match(root.headers.get('vary') || '', /cookie/i);
  const idx = await w.request('/index.html', { jar: a.jar });
  assert.ok([200, 307, 308].includes(idx.status), `/index.html ${idx.status}`);
  if (idx.status === 200) assert.ok(!isSignInPage(await idx.text()));
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-type'), /text\/html/);
  const html = await root.text();
  assert.match(html, /<title>[^<]*Rodillo/i);
  assert.match(html, new RegExp(`href="css/app\\.css\\?v=${STAMP}"`));
  assert.match(html, new RegExp(`src="js/app\\.js\\?v=${STAMP}"`));
  const ids = new Set([...html.matchAll(/\?v=(\d{12})/g)].map((m) => m[1]));
  assert.deepEqual([...ids], [STAMP]);

  const appJs = await w.request(`/js/app.js?v=${STAMP}`);
  assert.equal(appJs.status, 200);
  const js = await appJs.text();
  assert.match(js, new RegExp(`from '\\./ui\\.js\\?v=${STAMP}'`), 'imports carry the stamp');
  assert.doesNotMatch(js, /from '\.{1,2}\/[^'?]+\.js'/, 'no unstamped import');

  // everything the start page and the library load
  for (const m of html.matchAll(/(?:href|src)="([^"#:]+)"/g)) {
    assert.equal((await w.request(`/${m[1]}`)).status, 200, m[1]);
  }
  const lib = await (await w.request('/workouts/index.json')).json();
  for (const f of lib.workouts) assert.equal((await w.request(`/workouts/${f}`)).status, 200, f);
  for (const p of ['/plans/current.json', '/manifest.webmanifest', '/privacy', '/sounds/countdown-work.wav', '/css/app.css']) {
    assert.equal((await w.request(p)).status, 200, p);
  }
  // the repo's tooling is not published
  for (const p of ['/CLAUDE.md', '/package.json', '/tools/stamp.mjs', '/test/smoke.mjs', '/server/wrangler.toml', '/tsconfig.json']) {
    assert.equal((await w.request(p)).status, 404, p);
  }
  assert.match(await (await w.request('/join')).text(), /Join Rodillo/);
  assert.equal((await w.request('/api/auth/get-session')).status, 200);
});

// ------------------------------------------------------------------ the data API (session 3, server/API.md)

/** Seeded numbers, so every run rides the same ride. */
const seeded = (seed) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

/**
 * A ride as the app builds it (js/stats.js buildRide) from 1 Hz samples: easy riding, 5 x 3 min hard with recoveries,
 * 6 min at threshold, dropouts to 0 W, sprints past 150% FTP and gaps in heart rate, so every zone, NP, best and EF
 * path is used.
 * @param {{ start?: string, minutes?: number, ftp?: number, seed?: number, name?: string }} [o]
 */
function makeRide({ start = '2026-11-20T18:00:00Z', minutes = 60, ftp = 200, seed = 7, name = 'Test ride' } = {}) {
  const rnd = seeded(seed);
  const samples = [];
  let dist = 0;
  for (let i = 0; i < minutes * 60; i++) {
    const m = i / 60;
    const hard = m >= 15 && m < 45 && (m - 15) % 6 < 3;
    let p = hard ? 250 + rnd() * 40 : m >= 50 && m < 56 ? 0.92 * ftp + rnd() * 0.1 * ftp : 120 + 40 * Math.sin(i / 120) + rnd() * 25;
    if (i % 900 === 450) p = 0; // dropout
    if (i % 1200 >= 600 && i % 1200 < 610) p = 420 + rnd() * 80; // sprint
    const speed = 7 + rnd() * 4;
    dist += speed;
    samples.push({ t: i, power: p, hr: i % 700 < 15 ? 0 : 110 + Math.round(p / 5), cadence: 80 + Math.round(rnd() * 15), grade: 0, speed, distance: dist, target: hard ? 260 : 130, gear: 0, si: Math.floor(i / 300), st: i % 300, wt: i });
  }
  return buildRide(samples, { name, ftp, startMs: Date.parse(start), segs: null });
}

/** A heart-rate-only import, the way js/importer.js leaves one (no power stream, TSS from HR). */
function hrOnlyRide() {
  const d = makeRide({ start: '2026-11-18T12:00:00Z', minutes: 40, seed: 3 });
  Object.assign(d.summary, { kj: null, avgP: null, np: null, if: null, ef: null, decoupling: null, bests: {}, zones: null, tss: 41, tssFrom: 'hr', lthr: 165, tags: ['imported', 'outdoor'], source: 'garmin' });
  delete d.streams.power;
  return d;
}

/** A GET or a same-origin JSON POST, the way the app will call the API (session 4). */
async function api(path, { jar, body, method = body === undefined ? 'GET' : 'POST', origin = BASE, headers = {} } = {}) {
  const res = await w.request(`/api${path}`, {
    method, jar,
    headers: method === 'POST' ? { 'content-type': 'application/json', ...(origin ? { origin } : {}), ...headers } : headers,
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json, text };
}

const rideRows = async (uid) => (await w.db.prepare('SELECT * FROM rides WHERE user_id = ?1 ORDER BY id').bind(uid).all()).results;
const r2Keys = async (uid) => (await (await w.mf.getR2Bucket('RIDES')).list({ prefix: `${uid}/` })).objects.map((o) => o.key);

test('data API: signed out gets 401 from every endpoint, and nothing is written', async () => {
  const ride = makeRide(); // a full hour: the 401 must come back after the upload, not reset it
  const reads = ['/me', '/rides', `/rides/${ride.summary.id}`, '/plan', '/workouts', '/mine', '/notes'];
  for (const p of reads) assert.deepEqual(await api(p).then((r) => [r.status, r.body]), [401, { error: 'signed_out' }], p);
  const writes = [['/rides/save', { rides: [ride] }], ['/rides/delete', { ids: [ride.summary.id] }], ['/plan', { version: 0, doc: { days: {} } }], ['/notes', { version: 0, doc: 'x' }]];
  for (const [p, body] of writes) {
    assert.deepEqual(await api(p, { body }).then((r) => [r.status, r.body]), [401, { error: 'signed_out' }], p);
    assert.equal((await api(p, { body, jar: new Jar(), headers: { cookie: 'better-auth.session_token=forged.value' } })).status, 401, `forged ${p}`);
  }
  assert.equal((await w.db.prepare('SELECT COUNT(*) AS n FROM rides').first()).n, 0);
  assert.equal((await w.db.prepare('SELECT COUNT(*) AS n FROM docs').first()).n, 0);
});

test('data API: /api/me shows the account and its role, and a new rider has an empty ride list', async () => {
  const a = await account('rider');
  const me = await api('/me', { jar: a.jar });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.id, a.id);
  assert.equal(me.body.user.email, a.email);
  assert.equal(me.body.role, 'rider');
  assert.deepEqual(me.body.limits, LIMITS);
  const boss = await account('admin');
  assert.equal((await api('/me', { jar: boss.jar })).body.role, 'admin');
  assert.deepEqual((await api('/rides', { jar: a.jar })).body, { version: 1, rides: [] });
  for (const d of ['plan', 'workouts', 'mine', 'notes']) assert.deepEqual((await api(`/${d}`, { jar: a.jar })).body, { version: 0, doc: null }, d);
  const h = (await w.request('/api/me', { jar: a.jar })).headers;
  assert.equal(h.get('cache-control'), 'no-store');
  assert.match(h.get('content-type'), /application\/json/);
});

test('data API: a rider sees only their own rides, plan, workouts and notes; another rider\'s ride id is 404', async () => {
  const a = await account('rider');
  const b = await account('rider');
  const ride = makeRide({ name: 'A only' });
  const id = ride.summary.id;
  assert.equal((await api('/rides/save', { jar: a.jar, body: { rides: [ride] } })).status, 200);
  assert.equal((await api('/plan', { jar: a.jar, body: { version: 0, doc: { name: 'A plan', ftp: 250, days: {} } } })).status, 200);
  assert.equal((await api('/workouts', { jar: a.jar, body: { version: 0, doc: { version: 1, workouts: [{ id: 'coach-a', name: 'A' }] } } })).status, 200);
  assert.equal((await api('/mine', { jar: a.jar, body: { version: 0, doc: { version: 1, workouts: [{ id: 'mine-a', name: 'A' }], deleted: {} } } })).status, 200);
  assert.equal((await api('/notes', { jar: a.jar, body: { version: 0, doc: '# A notes' } })).status, 200);

  assert.deepEqual((await api('/rides', { jar: b.jar })).body, { version: 1, rides: [] });
  assert.deepEqual(await api(`/rides/${id}`, { jar: b.jar }).then((r) => [r.status, r.body]), [404, { error: 'not_found' }]);
  assert.equal((await api('/rides/2026-01-01T0000', { jar: a.jar })).status, 404, 'an id nobody has is 404 too');
  for (const d of ['plan', 'workouts', 'mine', 'notes']) assert.deepEqual((await api(`/${d}`, { jar: b.jar })).body, { version: 0, doc: null }, d);

  // B saves a ride with the same id (same minute) and deletes "A's" id: each stays in its own rider's data
  const bRide = makeRide({ name: 'B same minute', seed: 9 });
  assert.equal((await api('/rides/save', { jar: b.jar, body: { rides: [bRide] } })).status, 200);
  assert.equal((await api(`/rides/${id}`, { jar: a.jar })).body.summary.name, 'A only');
  assert.equal((await api(`/rides/${id}`, { jar: b.jar })).body.summary.name, 'B same minute');
  assert.deepEqual((await api('/rides/delete', { jar: b.jar, body: { ids: [id] } })).body, { version: 1, rides: [] });
  assert.equal((await api(`/rides/${id}`, { jar: a.jar })).status, 200, 'A still has it');
  assert.deepEqual(await r2Keys(a.id), [`${a.id}/rides/${id}.json`]);
  assert.deepEqual(await r2Keys(b.id), []);
  assert.equal((await api('/plan', { jar: a.jar })).body.doc.name, 'A plan');
  assert.equal((await api('/notes', { jar: a.jar })).body.doc, '# A notes');
});

test('data API: saving the same ride again, or twice in one batch, stores one ride', async () => {
  const a = await account('rider');
  const ride = makeRide({ start: '2026-11-21T07:30:00Z' });
  const first = await api('/rides/save', { jar: a.jar, body: { rides: [ride] } });
  assert.equal(first.status, 200);
  const retry = await api('/rides/save', { jar: a.jar, body: { rides: [ride] } }); // the response got lost: the app retries
  assert.deepEqual(retry.body, first.body);
  const renamed = structuredClone(ride);
  renamed.summary.name = 'Renamed';
  const twice = await api('/rides/save', { jar: a.jar, body: { rides: [ride, renamed] } });
  assert.equal(twice.status, 200);
  assert.equal(twice.body.rides.length, 1);
  assert.equal(twice.body.rides[0].name, 'Renamed', 'the last copy wins, as a second save would');
  assert.equal((await rideRows(a.id)).length, 1);
  assert.deepEqual(await r2Keys(a.id), [`${a.id}/rides/${ride.summary.id}.json`]);
  assert.equal((await api(`/rides/${ride.summary.id}`, { jar: a.jar })).body.summary.name, 'Renamed');
});

test('data API: ride summaries match js/stats.js for the same ride, whatever the client sent', async () => {
  const a = await account('rider');
  const ride = makeRide({ start: '2026-11-22T17:05:00Z', ftp: 210 });
  const app = structuredClone(ride.summary); // what the app worked out
  assert.ok(app.zones.every((s) => s > 0), 'the ride uses every zone');
  for (const d of [5, 60, 300, 1200, 3600]) assert.ok(app.bests[d] > 0, `best ${d} s`);
  const sent = structuredClone(ride);
  Object.assign(sent.summary, { np: 999, tss: 1, if: 9, avgP: 1, kj: 1, ef: 9, durSec: 5, bests: { 60: 2000 }, zones: [3600, 0, 0, 0, 0, 0, 0] });
  const saved = await api('/rides/save', { jar: a.jar, body: { rides: [sent] } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.rides[0], app, 'the index entry is the app\'s summary');
  const file = (await api(`/rides/${app.id}`, { jar: a.jar })).body;
  assert.deepEqual(file.summary, app, 'and so is the stored file\'s');
  assert.deepEqual(file.streams, ride.streams, 'streams are stored as sent');
  assert.deepEqual(file.intervals, ride.intervals);
  const row = (await rideRows(a.id))[0];
  assert.deepEqual([row.tss, row.duration_s, row.started_at], [app.tss, app.durSec, Date.parse(app.start)]);

  // a heart-rate-only import keeps its HR-based TSS and gets no power numbers
  const hr = hrOnlyRide();
  const back = (await api('/rides/save', { jar: a.jar, body: { rides: [hr] } })).body.rides.find((r) => r.id === hr.summary.id);
  assert.deepEqual(back, hr.summary);
});

test('data API: a write with a stale version gets 409 and changes nothing; the retry keeps both edits', async () => {
  const a = await account('rider');
  const plan = { name: 'My plan', ftp: 200, ftpSetAt: '2026-11-01T00:00:00.000Z', days: { '2026-11-30': 'z2-60' }, settings: { riderKg: 70 }, settingsSetAt: { riderKg: '2026-11-01T00:00:00.000Z' } };
  assert.deepEqual((await api('/plan', { jar: a.jar, body: { version: 0, doc: plan } })).body, { version: 1 });
  const again = await api('/plan', { jar: a.jar, body: { version: 0, doc: { name: 'second create' } } });
  assert.deepEqual([again.status, again.body], [409, { error: 'stale', version: 1, doc: plan }], 'create twice: the second is refused, like starterPlan');
  const read = await api('/plan', { jar: a.jar });
  assert.deepEqual(read.body, { version: 1, doc: plan }, 'the shape is coach/plan.json as sent');

  // settings sync and the coach both read version 1
  const settingsEdit = structuredClone(read.body.doc);
  settingsEdit.settings.riderKg = 71;
  settingsEdit.settingsSetAt.riderKg = '2026-11-29T10:00:00.000Z';
  assert.deepEqual((await api('/plan', { jar: a.jar, body: { version: 1, doc: settingsEdit } })).body, { version: 2 });
  const coachEdit = structuredClone(read.body.doc);
  coachEdit.days['2026-12-01'] = 'vo2-5x3';
  const stale = await api('/plan', { jar: a.jar, body: { version: 1, doc: coachEdit } });
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.body, { error: 'stale', version: 2, doc: settingsEdit }, 'the current doc comes back');
  assert.deepEqual((await api('/plan', { jar: a.jar })).body, { version: 2, doc: settingsEdit }, 'nothing written');
  // updatePlan's retry: apply the edit again on the doc the 409 returned
  const merged = structuredClone(stale.body.doc);
  merged.days['2026-12-01'] = 'vo2-5x3';
  assert.deepEqual((await api('/plan', { jar: a.jar, body: { version: stale.body.version, doc: merged } })).body, { version: 3 });
  const end = (await api('/plan', { jar: a.jar })).body.doc;
  assert.equal(end.settings.riderKg, 71);
  assert.equal(end.days['2026-12-01'], 'vo2-5x3');
  assert.equal((await api('/plan', { jar: a.jar, body: { version: 99, doc: plan } })).status, 409, 'a version from the future');

  // the same check on the other docs
  assert.deepEqual((await api('/mine', { jar: a.jar, body: { version: 0, doc: { version: 1, workouts: [], deleted: {} } } })).body, { version: 1 });
  assert.equal((await api('/mine', { jar: a.jar, body: { version: 1, doc: { version: 1, workouts: [{ id: 'mine-x' }], deleted: {} } } })).status, 200);
  assert.equal((await api('/mine', { jar: a.jar, body: { version: 1, doc: { version: 1, workouts: [], deleted: {} } } })).status, 409);
  assert.equal((await api('/notes', { jar: a.jar, body: { version: 1, doc: 'never created' } })).status, 409, 'no doc yet: only version 0 creates');
  assert.deepEqual((await api('/notes', { jar: a.jar })).body, { version: 0, doc: null });
});

test('data API: bad bodies are refused whole, with nothing saved', async () => {
  const a = await account('rider');
  const good = makeRide({ start: '2026-11-23T06:00:00Z' });
  const bad = makeRide({ start: '2026-11-24T06:00:00Z' });
  bad.streams.power[100] = -5;
  const r = await api('/rides/save', { jar: a.jar, body: { rides: [good, bad] } });
  assert.deepEqual([r.status, r.body.error, r.body.at], [400, 'bad_ride', 1]);
  assert.deepEqual(await rideRows(a.id), [], 'not even the good one');
  assert.deepEqual(await r2Keys(a.id), []);
  const cases = [
    [{ rides: [] }, 'bad_request'], [{}, 'bad_request'], ['not json', 'bad_request'],
    [{ rides: [{ ...good, summary: { ...good.summary, id: '../../other-user/x' } }] }, 'bad_ride'],
    [{ rides: [{ ...good, summary: { ...good.summary, start: 'soon' } }] }, 'bad_ride'],
    [{ rides: [{ ...good, summary: { ...good.summary, ftp: 0 } }] }, 'bad_ride'],
    [{ rides: [{ ...good, streams: { ...good.streams, power: ['200'] } }] }, 'bad_ride'],
    [{ rides: [{ summary: { ...good.summary, tss: 'x' }, streams: {} }] }, 'bad_ride'],
  ];
  for (const [body, error] of cases) assert.equal((await api('/rides/save', { jar: a.jar, body })).body?.error, error, JSON.stringify(body).slice(0, 80));
  for (const [path, body] of [['/plan', { version: 0, doc: [1] }], ['/workouts', { version: 0, doc: { workouts: 'no' } }], ['/mine', { version: 0, doc: {} }], ['/notes', { version: 0, doc: { text: 'x' } }]]) {
    assert.equal((await api(path, { jar: a.jar, body })).body.error, 'bad_doc', path);
  }
  assert.equal((await api('/plan', { jar: a.jar, body: { doc: {} } })).body.error, 'bad_request', 'no version');
  assert.equal((await api('/rides/delete', { jar: a.jar, body: { ids: ['nope/../x'] } })).body.error, 'bad_request');
  assert.equal((await w.db.prepare('SELECT COUNT(*) AS n FROM docs WHERE user_id = ?1').bind(a.id).first()).n, 0);
});

test('data API: size limits (one ride alone up to rideBytes, a batch up to batchBytes, batchRides rides)', async () => {
  const a = await account('rider');
  const huge = makeRide({ minutes: 6 * 60, start: '2026-11-10T06:00:00Z' }); // about 550 KB
  const tooBig = await api('/rides/save', { jar: a.jar, body: { rides: [huge] } });
  assert.equal(tooBig.status, 413);
  assert.deepEqual(tooBig.body.limits, LIMITS);
  const long = makeRide({ minutes: 3.5 * 60, start: '2026-11-11T06:00:00Z' }); // about 320 KB: alone it's fine
  assert.ok(JSON.stringify({ rides: [long] }).length > LIMITS.batchBytes);
  assert.equal((await api('/rides/save', { jar: a.jar, body: { rides: [long] } })).status, 200);
  const hour = makeRide({ start: '2026-11-12T06:00:00Z' });
  assert.equal((await api('/rides/save', { jar: a.jar, body: { rides: [long, hour] } })).status, 413, 'but not with another ride');
  const many = Array.from({ length: LIMITS.batchRides + 1 }, (_, i) => makeRide({ minutes: 1, start: `2026-11-13T0${Math.floor(i / 6)}:${String((i % 6) * 10).padStart(2, '0')}:00Z` }));
  assert.equal((await api('/rides/save', { jar: a.jar, body: { rides: many } })).status, 413);
  assert.equal((await api('/rides/save', { jar: a.jar, body: { rides: many.slice(0, LIMITS.batchRides) } })).body.rides.length, LIMITS.batchRides + 1);
  assert.equal((await api('/notes', { jar: a.jar, body: { version: 0, doc: 'x'.repeat(LIMITS.notesBytes + 10) } })).status, 413);
  assert.equal((await api('/plan', { jar: a.jar, body: { version: 0, doc: { pad: 'x'.repeat(LIMITS.docBytes) } } })).status, 413);
  assert.equal((await api('/rides/delete', { jar: a.jar, body: { ids: Array.from({ length: LIMITS.deleteIds + 1 }, (_, i) => `2026-01-01T${String(i).padStart(4, '0')}`) } })).status, 413);
});

test('data API: delete removes the index entry and the file; ids already gone are fine', async () => {
  const a = await account('rider');
  const r1 = makeRide({ minutes: 20, start: '2026-11-25T06:00:00Z' });
  const r2 = makeRide({ minutes: 20, start: '2026-11-26T06:00:00Z' });
  assert.equal((await api('/rides/save', { jar: a.jar, body: { rides: [r1, r2] } })).body.rides.length, 2);
  const del = await api('/rides/delete', { jar: a.jar, body: { ids: [r1.summary.id, '2026-01-01T0000', r1.summary.id] } });
  assert.equal(del.status, 200);
  assert.deepEqual(del.body.rides.map((r) => r.id), [r2.summary.id]);
  assert.deepEqual(await r2Keys(a.id), [`${a.id}/rides/${r2.summary.id}.json`]);
  assert.equal((await api(`/rides/${r1.summary.id}`, { jar: a.jar })).status, 404);
  assert.equal((await api('/rides/delete', { jar: a.jar, body: { ids: [r1.summary.id] } })).status, 200, 'again: nothing to do');
});

test('data API: writes are same-origin JSON POSTs only, even signed in; reads are GET only', async () => {
  const a = await account('rider');
  const ride = makeRide({ start: '2026-11-27T06:00:00Z' }); // a full hour: refusals come back after the upload too
  const tries = [
    [{ origin: 'https://evil.example' }, 403, 'cross_origin'],
    [{ origin: null }, 403, 'cross_origin'],
    [{ headers: { 'sec-fetch-site': 'cross-site' } }, 403, 'cross_origin'],
    [{ headers: { 'sec-fetch-site': 'same-site' } }, 403, 'cross_origin'],
    [{ headers: { 'content-type': 'text/plain' } }, 415, 'json_only'],
    [{ headers: { 'content-type': 'application/x-www-form-urlencoded' } }, 415, 'json_only'],
  ];
  for (const [path, body] of [['/rides/save', { rides: [ride] }], ['/rides/delete', { ids: [ride.summary.id] }], ['/plan', { version: 0, doc: {} }], ['/notes', { version: 0, doc: 'x' }]]) {
    for (const [o, status, error] of tries) {
      assert.deepEqual(await api(path, { jar: a.jar, body, ...o }).then((r) => [r.status, r.body]), [status, { error }], `${path} ${JSON.stringify(o)}`);
    }
    // a cross-origin write is refused before the session: same answer signed out
    assert.equal((await api(path, { body, origin: 'https://evil.example' })).status, 403);
  }
  assert.deepEqual(await api('/rides/save', { jar: a.jar, method: 'GET' }).then((r) => [r.status, r.body]), [405, { error: 'post_only' }]);
  assert.deepEqual(await api('/rides', { jar: a.jar, body: {} }).then((r) => [r.status, r.body]), [405, { error: 'get_only' }]);
  assert.equal((await api('/me', { jar: a.jar, method: 'DELETE' })).status, 405);
  assert.equal((await api('/plans', { jar: a.jar })).status, 404);
  assert.deepEqual(await rideRows(a.id), []);
  assert.equal((await w.db.prepare('SELECT COUNT(*) AS n FROM docs WHERE user_id = ?1').bind(a.id).first()).n, 0);
});

// ------------------------------------------------------------------ bike photos (session 4)

/** A small WebP file (RIFF header, VP8L chunk) padded to `size` bytes. */
function webp(size = 2048, fill = 7) {
  const b = new Uint8Array(size).fill(fill);
  b.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0);
  new DataView(b.buffer).setUint32(4, size - 8, true);
  b.set([...'WEBPVP8L'].map((c) => c.charCodeAt(0)), 8);
  return b;
}
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

test('bike photos: a rider stores and reads their own, another rider gets 404, WebP only, size limit', async () => {
  const a = await account('rider');
  const b = await account('rider');
  const model = 'canyon-lux-trail-cf-7';
  assert.deepEqual(await api(`/garage/${model}`, { jar: a.jar }).then((r) => [r.status, r.body]), [404, { error: 'not_found' }], 'none yet');
  const img = webp(80 * 1024);
  const put = await api(`/garage/${model}`, { jar: a.jar, body: { image: b64(img) } });
  assert.deepEqual([put.status, put.body], [200, { ok: true, bytes: img.length }]);
  const res = await w.request(`/api/garage/${model}`, { jar: a.jar });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/webp');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), img);
  assert.deepEqual(await r2Keys(a.id), [`${a.id}/garage/${model}.webp`]);
  assert.equal((await api(`/garage/${model}`, { jar: b.jar })).status, 404, "another rider's photo is 404");
  assert.equal((await api(`/garage/${model}`)).status, 401, 'signed out');
  assert.equal((await api(`/garage/${model}`, { body: { image: b64(img) } })).status, 401);

  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  assert.deepEqual(await api('/garage/x', { jar: a.jar, body: { image: b64(png) } }).then((r) => [r.status, r.body.error]), [400, 'bad_photo']);
  assert.equal((await api('/garage/x', { jar: a.jar, body: { image: '%%%' } })).status, 400);
  assert.equal((await api('/garage/x', { jar: a.jar, body: {} })).status, 400);
  const over = await api('/garage/x', { jar: a.jar, body: { image: b64(webp(LIMITS.photoBytes + 1)) } });
  assert.deepEqual([over.status, over.body.error, over.body.limits], [413, 'too_large', LIMITS]);
  assert.equal((await api('/garage/x', { jar: a.jar, body: { image: b64(webp(LIMITS.photoBytes)) } })).status, 200, 'exactly at the limit');
  for (const bad of ['/garage/', '/garage/Upper', '/garage/a%2Fb', '/garage/..', '/garage/%E0%A4%A']) assert.equal((await api(bad, { jar: a.jar })).status, 404, bad);
  assert.equal((await api(`/garage/${model}`, { jar: a.jar, body: { image: b64(img) }, origin: 'https://evil.example' })).status, 403, 'same-origin writes only');
  assert.equal((await api(`/garage/${model}`, { jar: a.jar, body: { image: b64(img) }, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await api(`/garage/${model}`, { jar: a.jar, method: 'DELETE' })).status, 405);
});

// ------------------------------------------------------------------ js/api-sync.js against the real Worker (session 4)

/** The app's API client, calling this Worker the way the browser does (same origin, the session cookie). */
function appClient(jar, hook = async () => {}) {
  let signedOut = 0;
  const s = new ApiSync({
    fetchImpl: async (url, init = {}) => {
      await hook(url, init);
      return w.request(url, { ...init, jar, headers: { ...(init.headers || {}), origin: BASE } });
    },
    onSignedOut: () => signedOut++,
  });
  return Object.assign(s, { signedOutCount: () => signedOut });
}

test('app client: plan read-modify-write keeps a write that landed in between (409 retried on the returned doc)', async () => {
  const a = await account('rider');
  const s = appClient(a.jar);
  assert.equal(await s.getJson(PLAN_PATH), null, 'no plan yet');
  await s.putJson(PLAN_PATH, { name: 'My plan', ftp: 200, days: {} }, 'start', 0);
  await assert.rejects(s.putJson(PLAN_PATH, { name: 'second create' }, 'start', 0), (e) => e.status === 409 && e.body.doc.name === 'My plan');
  let coach = true, gets = 0;
  const s2 = appClient(a.jar, async (url, init) => {
    if (url === '/api/plan' && init.method === 'GET') gets++;
    if (url === '/api/plan' && init.method === 'POST' && coach) { // the coach writes between our read and our write
      coach = false;
      const cur = (await api('/plan', { jar: a.jar })).body;
      assert.equal((await api('/plan', { jar: a.jar, body: { version: cur.version, doc: { ...cur.doc, days: { '2026-12-01': 'z2-60' } } } })).status, 200);
    }
  });
  const plan = await s2.updatePlan((p) => { p.settings = { ...p.settings, cda: 0.3 }; p.settingsSetAt = { cda: '2026-11-29T20:00:00Z' }; }, 'settings');
  assert.equal(plan.settings.cda, 0.3);
  const now = (await api('/plan', { jar: a.jar })).body;
  assert.deepEqual([now.version, now.doc.days, now.doc.settings.cda], [3, { '2026-12-01': 'z2-60' }, 0.3], 'both edits, version 3');
  assert.equal(gets, 1, 'the retry used the doc the 409 returned');
  const mine = await s.updateJson(MINE_PATH, (d) => { d.workouts.push({ id: 'mine-x', name: 'X' }); }, 'mine', () => ({ version: 1, workouts: [], deleted: {} }));
  assert.equal(mine.workouts.length, 1);
  assert.equal((await api('/mine', { jar: a.jar })).body.doc.workouts[0].id, 'mine-x');
});

test('app client: an import goes in saves within the limits; stale bigger limits get 413 and are packed again', async () => {
  const a = await account('rider');
  const s = appClient(a.jar);
  const docs = Array.from({ length: 5 }, (_, i) => makeRide({ start: `2026-09-${String(i + 1).padStart(2, '0')}T18:00:00Z`, seed: i + 20 }));
  const seen = [];
  const index = await s.pushRides(docs, 'import', (x, y) => seen.push(`${x}/${y}`));
  assert.deepEqual(index.rides.map((r) => r.id), docs.map((d) => d.summary.id));
  assert.deepEqual(seen, ['2/5', '4/5', '5/5'], 'about 92 KB a ride: two per 256 KB save');
  assert.equal(index.rides[0].np, docs[0].summary.np, "the server's summary, the same numbers");

  // a client that still has bigger limits than the server's: the first save is refused whole, the rest fits
  const b = await account('rider');
  const stale = appClient(b.jar);
  stale.takeLimits({ ...LIMITS, batchBytes: 4 * 1024 * 1024, batchRides: 10 });
  const idx = await stale.pushRides(docs, 'import');
  assert.equal(idx.rides.length, 5);
  assert.deepEqual(stale.limits, { ...LIMITS }, 'the limits from the 413 answer');
  assert.equal((await rideRows(b.id)).length, 5);

  // one ride, saved twice from two devices: one ride; then deleted; 404 reads as null
  const again = await appClient(a.jar).pushRide(docs[0]);
  assert.equal(again.rides.length, 5);
  assert.equal((await s.getJson(`rides/2026/${docs[0].summary.id}.json`)).json.summary.id, docs[0].summary.id);
  assert.deepEqual((await s.deleteRide(docs[0].summary.id)).rides.length, 4);
  assert.equal(await s.getJson(`rides/2026/${docs[0].summary.id}.json`), null);
  assert.equal(await appClient(b.jar).getJson(`rides/2026/${docs[1].summary.id}.json`).then((r) => r.json.summary.id), docs[1].summary.id);
  assert.deepEqual((await s.fetchIndex()).length, 4);
});

test("app client: Continue with Google from the app comes back to ?signin=done, or ?signin=failed&error=invite_... without an invite", async () => {
  /** startSignIn() in js/app.js: signInUrl() with the app's page, then Google, then where the Worker sends the rider */
  const roundTrip = async (profile) => {
    const jar = new Jar(), ip = ipOf();
    const s = new ApiSync({ fetchImpl: (url, init = {}) => w.request(url, { ...init, jar, ip, headers: { ...(init.headers || {}), origin: BASE } }) });
    const url = new URL(await s.signInUrl('/?signin=done', '/?signin=failed'));
    assert.equal(url.origin, 'https://accounts.google.com');
    return { ...(await w.finishGoogle({ url, jar, ip, profile })), jar };
  };
  // an existing rider (signed in once through an invite): back on the app, signed in
  const inv = await invite(), p = person();
  assert.equal((await w.signIn({ code: inv.code, profile: p, ip: ipOf() })).error, null);
  const back = await roundTrip(p);
  assert.equal(back.location.pathname + back.location.search, '/?signin=done');
  assert.equal((await api('/me', { jar: back.jar })).body.user.email, p.email);
  // a Google account with no Rodillo account and no invite: refused, back on the app with the reason (signInError())
  const stranger = person();
  const no = await roundTrip(stranger);
  assert.equal(no.location.pathname, '/');
  assert.equal(no.location.searchParams.get('signin'), 'failed');
  assert.match(no.error || '', /^invite_/);
  assert.equal((await api('/me', { jar: no.jar })).status, 401);
  assert.deepEqual(await users(stranger.email), []);
});

test('app client: bike photos round trip; sign-out ends the session and the next call is a 401', async () => {
  const a = await account('rider');
  const s = appClient(a.jar);
  assert.equal(await s.photo('canyon-aeroad-cf-slx-7-di2'), null);
  const img = webp(4096, 3);
  await s.putPhoto('canyon-aeroad-cf-slx-7-di2', img);
  assert.equal(await s.photo('canyon-aeroad-cf-slx-7-di2'), `data:image/webp;base64,${b64(img)}`);
  assert.equal((await s.me()).user.id, a.id);
  await s.signOut();
  await assert.rejects(s.getJson(PLAN_PATH), (e) => e.status === 401);
  assert.equal(s.signedOutCount(), 1);
  await s.signOut(); // already signed out: fine
});

/**
 * CPU milliseconds of fn over runs (after warming up): the median (reported), the lower quartile (asserted) and the
 * first, cold run. Launch session 6: the bounds are checked on the lower quartile because a busy machine (npm run
 * check running next to these tests) only ever adds time; on the median a 4-hour ride once measured 6.4 ms against a
 * 7 ms bound under load (3.9 ms on a quiet machine) and failed a run that was fine.
 */
function cpuMs(fn, runs = 25) {
  const one = () => { const t = process.cpuUsage(); fn(); const c = process.cpuUsage(t); return (c.user + c.system) / 1000; };
  const cold = one();
  for (let i = 0; i < 5; i++) fn();
  const xs = Array.from({ length: runs }, one).sort((x, y) => x - y);
  return { cold, median: xs[Math.floor(runs / 2)], low: xs[Math.floor(runs / 4)] };
}

test('data API: a 1-hour ride saves well under the free plan\'s 10 ms of CPU, and a full batch under it', (t) => {
  const hour = JSON.stringify({ rides: [makeRide({ start: '2026-11-28T06:00:00Z' })] });
  const one = cpuMs(() => assert.ok('rides' in prepareRides(hour)));
  // the biggest batch a client may send: rides packed to batchBytes
  const rides = [];
  for (let i = 0; JSON.stringify({ rides: [...rides, makeRide({ minutes: 50, start: `2026-11-0${i + 1}T06:00:00Z` })] }).length <= LIMITS.batchBytes; i++) rides.push(makeRide({ minutes: 50, start: `2026-11-0${i + 1}T06:00:00Z` }));
  const batch = JSON.stringify({ rides });
  const full = cpuMs(() => assert.ok('rides' in prepareRides(batch)));
  const alone = JSON.stringify({ rides: [makeRide({ minutes: 4 * 60, start: '2026-11-15T06:00:00Z' })] });
  assert.ok(alone.length <= LIMITS.rideBytes + 1000, `4 hours: ${alone.length}`);
  const big = cpuMs(() => assert.ok('rides' in prepareRides(alone)));
  t.diagnostic(`1-hour ride ${(hour.length / 1024).toFixed(0)} KB: ${one.median.toFixed(2)} ms (cold ${one.cold.toFixed(2)}); `
    + `batch of ${rides.length} at ${(batch.length / 1024).toFixed(0)} KB: ${full.median.toFixed(2)} ms (cold ${full.cold.toFixed(2)}); `
    + `4-hour ride alone ${(alone.length / 1024).toFixed(0)} KB: ${big.median.toFixed(2)} ms`);
  // the session check adds 1 to 2 ms (server/README.md); the rest of the request is waiting on D1 and R2
  // 10 ms of CPU per request on the free plan, 1 to 2 ms of it the session check: 8 ms is the real ceiling
  assert.ok(one.low < 3, `1-hour ride: ${one.low} ms (median ${one.median})`);
  assert.ok(full.low < 6, `full batch: ${full.low} ms (median ${full.median})`);
  assert.ok(big.low < 8, `4-hour ride alone: ${big.low} ms (median ${big.median})`);
});

test('bike photos: the biggest upload decodes well under the free plan\'s 10 ms of CPU', (t) => {
  const body = JSON.stringify({ image: b64(webp(LIMITS.photoBytes)) });
  const c = cpuMs(() => assert.ok('bytes' in photoFrom(body, LIMITS.photoBytes)));
  t.diagnostic(`photo of ${LIMITS.photoBytes / 1024} KB: ${c.median.toFixed(2)} ms (cold ${c.cold.toFixed(2)})`);
  assert.ok(c.low < 4, `photo decode: ${c.low} ms (median ${c.median})`);
});

/** D1 with a count of the statements run (a batch counts each statement), for the free plan's 50 per request. */
function countQueries(db) {
  let n = 0;
  const real = new WeakMap();
  const call = (t, k) => { const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; };
  const wrap = (st) => {
    const p = new Proxy(st, {
      get(t, k) {
        if (k === 'bind') return (...a) => wrap(t.bind(...a));
        if (['first', 'all', 'run', 'raw'].includes(k)) return (...a) => { n++; return t[k](...a); };
        return call(t, k);
      },
    });
    real.set(p, st);
    return p;
  };
  const proxy = new Proxy(db, {
    get(t, k) {
      if (k === 'prepare') return (sql) => wrap(t.prepare(sql));
      if (k === 'batch') return (list) => { n += list.length; return t.batch(list.map((s) => real.get(s) ?? s)); };
      return call(t, k);
    },
  });
  return { db: proxy, take() { const x = n; n = 0; return x; } };
}

test('data API: every endpoint stays well under 50 D1 queries per request, session check included', async (t) => {
  const a = await account('rider');
  const c = countQueries(w.db);
  // the same handler and Better Auth the Worker runs, in Node, on the test's D1 and R2 (both counted together)
  const auth = betterAuth(authOptions({ ...TEST_ENV, DB: c.db, RIDES: null }));
  const env = { ...TEST_ENV, DB: c.db, RIDES: await w.mf.getR2Bucket('RIDES') };
  const deps = { getSession: (headers) => auth.api.getSession({ headers }) };
  const call = async (path, body) => {
    const headers = { cookie: a.jar.header() };
    if (body !== undefined) Object.assign(headers, { 'content-type': 'application/json', origin: BASE });
    const res = await dataApi(new Request(`${BASE}/api${path}`, { method: body === undefined ? 'GET' : 'POST', headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), env, deps);
    await res.arrayBuffer();
    return { status: res.status, queries: c.take() };
  };
  // Better Auth reads the schema once per instance (sqlite_master, pragma_table_info): in the Worker that is once per
  // isolate, not per request. Counted on its own, then every request after it.
  await auth.api.getSession({ headers: new Headers({ cookie: a.jar.header() }) });
  const warmUp = c.take();
  assert.ok(warmUp <= 20, `Better Auth warm-up: ${warmUp} queries`);
  const ten = Array.from({ length: LIMITS.batchRides }, (_, i) => makeRide({ minutes: 5, start: `2026-10-${String(i + 1).padStart(2, '0')}T06:00:00Z` }));
  const steps = [
    ['GET /me', '/me'], ['POST /rides/save (10 rides)', '/rides/save', { rides: ten }], ['GET /rides', '/rides'],
    ['GET /rides/<id>', `/rides/${ten[0].summary.id}`], ['POST /plan create', '/plan', { version: 0, doc: { days: {} } }],
    ['POST /plan stale', '/plan', { version: 7, doc: { days: {} } }], ['GET /plan', '/plan'],
    ['POST /rides/delete (10 ids)', '/rides/delete', { ids: ten.map((r) => r.summary.id) }],
    ['POST /garage/<model>', '/garage/test-bike', { image: b64(webp(1024)) }], ['GET /garage/<model>', '/garage/test-bike'],
    ['GET /import/rides (rider: refused)', '/import/rides'],
  ];
  const seen = [];
  for (const [name, path, body] of steps) {
    const r = await call(path, body);
    assert.ok(r.status === 200 || (name.includes('stale') && r.status === 409) || (name.includes('refused') && r.status === 403), `${name}: ${r.status}`);
    seen.push(`${name} ${r.queries}`);
    assert.ok(r.queries <= 13, `${name}: ${r.queries} queries`);
  }
  // the root (launch session 5): the app's HTML costs one session check per visit
  await auth.api.getSession({ headers: new Headers({ cookie: a.jar.header() }) });
  const root = c.take();
  assert.ok(root <= 3, `GET / session check: ${root} queries`);
  seen.push(`GET / ${root}`);
  t.diagnostic(`D1 queries: Better Auth warm-up ${warmUp} (once per isolate), then ${seen.join(', ')}`);
});

// ------------------------------------------------------------------ accounts: delete, pause, the riders list (session 6)

/** A rider with something in every store: 2 rides, plan, notes, mine, a bike photo, and the invite they joined with. */
async function riderWithData(role = 'rider') {
  const a = await account(role);
  const rides = [makeRide({ start: '2026-11-10T06:00:00Z', minutes: 10 }), makeRide({ start: '2026-11-11T06:00:00Z', minutes: 10, seed: 3 })];
  assert.equal((await api('/rides/save', { jar: a.jar, body: { rides } })).status, 200);
  for (const [doc, body] of [['plan', { name: 'P', days: { '2026-12-01': 'z2-60' } }], ['notes', '# notes'], ['mine', { version: 1, workouts: [], deleted: {} }]]) {
    assert.equal((await api(`/${doc}`, { jar: a.jar, body: { version: 0, doc: body } })).status, 200, doc);
  }
  assert.equal((await api('/garage/canyon-lux-trail-cf-7', { jar: a.jar, body: { image: b64(webp(4096)) } })).status, 200);
  const inv = (await w.db.prepare('SELECT code FROM invites WHERE used_by = ?1').bind(a.id).first()).code;
  return { ...a, rides: rides.map((r) => r.summary.id), invite: inv };
}

/** Everything D1 and R2 hold for a user id. */
async function holdings(uid) {
  const count = async (sql) => (await w.db.prepare(sql).bind(uid).first()).n;
  return {
    user: await count('SELECT COUNT(*) AS n FROM "user" WHERE id = ?1'),
    sessions: await count('SELECT COUNT(*) AS n FROM session WHERE "userId" = ?1'),
    accounts: await count('SELECT COUNT(*) AS n FROM account WHERE "userId" = ?1'),
    rides: await count('SELECT COUNT(*) AS n FROM rides WHERE user_id = ?1'),
    docs: await count('SELECT COUNT(*) AS n FROM docs WHERE user_id = ?1'),
    r2: (await r2Keys(uid)).length,
  };
}
const FULL = { user: 1, sessions: 1, accounts: 1, rides: 2, docs: 3, r2: 3 };
const GONE = { user: 0, sessions: 0, accounts: 0, rides: 0, docs: 0, r2: 0 };

test('delete my account: everything of rider A goes, rider B keeps every ride, doc and photo; the invite stays as a record', async () => {
  const a = await riderWithData(), b = await riderWithData();
  assert.deepEqual(await holdings(a.id), FULL);
  assert.deepEqual(await holdings(b.id), FULL);
  const bIndex = (await api('/rides', { jar: b.jar })).text;
  const bPlan = (await api('/plan', { jar: b.jar })).body;
  const del = await api('/account/delete', { jar: a.jar, body: { confirm: 'DELETE' } });
  assert.deepEqual([del.status, del.body], [200, { ok: true, objects: 3 }]);
  assert.deepEqual(await holdings(a.id), GONE);
  // rider B: untouched, through the API and in storage
  assert.deepEqual(await holdings(b.id), FULL);
  assert.equal((await api('/rides', { jar: b.jar })).text, bIndex);
  assert.deepEqual((await api('/plan', { jar: b.jar })).body, bPlan);
  assert.equal((await api(`/rides/${b.rides[0]}`, { jar: b.jar })).status, 200);
  assert.equal((await api('/garage/canyon-lux-trail-cf-7', { jar: b.jar })).status, 200);
  // A's invite stays used, without the link to the account; the admin list shows "a deleted account"
  const inv = await row(a.invite);
  assert.ok(inv.used_at > 0);
  assert.equal(inv.used_by, null);
  assert.equal((await row(b.invite)).used_by, b.id);
  // A's old cookie is dead; the same Google account is a stranger now: no invite, no account
  assert.equal((await api('/me', { jar: a.jar })).status, 401);
  assert.equal((await w.request('/', { jar: a.jar }).then((r) => r.text())).includes('data-page="app-signin"'), true);
  const again = await w.signIn({ profile: a.profile, ip: ipOf() });
  assert.equal(again.error, 'invite_missing', 'signing in again needs a new invite');
  assert.deepEqual(await users(a.email), []);
  const back = await w.signIn({ code: (await invite()).code, profile: a.profile, ip: ipOf() });
  assert.equal(back.error, null, 'a new invite works');
  assert.notEqual(back.session.user.id, a.id, 'a new, empty account');
  assert.deepEqual((await api('/rides', { jar: back.jar })).body, { version: 1, rides: [] });
});

test('delete my account: refused signed out, cross-origin, without DELETE, and for the admin; nothing goes', async () => {
  const a = await riderWithData();
  assert.deepEqual(await api('/account/delete', { body: { confirm: 'DELETE' } }).then((r) => [r.status, r.body.error]), [401, 'signed_out']);
  assert.equal((await api('/account/delete', { jar: a.jar, body: { confirm: 'DELETE' }, origin: 'https://evil.example' })).status, 403);
  assert.equal((await api('/account/delete', { jar: a.jar, body: { confirm: 'DELETE' }, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await api('/account/delete', { jar: a.jar, body: { confirm: 'DELETE' }, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await api('/account/delete', { jar: a.jar, method: 'GET' })).status, 405);
  for (const body of [{}, { confirm: 'delete' }, { confirm: true }, 'not json']) {
    assert.deepEqual(await api('/account/delete', { jar: a.jar, body }).then((r) => [r.status, r.body?.error]), [400, 'confirm'], JSON.stringify(body));
  }
  assert.deepEqual(await holdings(a.id), FULL);
  const admin = await riderWithData('admin');
  assert.deepEqual(await api('/account/delete', { jar: admin.jar, body: { confirm: 'DELETE' } }).then((r) => [r.status, r.body.error]), [403, 'admin_account']);
  assert.deepEqual(await holdings(admin.id), FULL);
});

test('admin riders: the list shows name, email, joined, last active, rides and status, newest first', async () => {
  const admin = await account('admin');
  const a = await riderWithData();
  const list = await admin_('riders', admin.jar);
  assert.equal(list.status, 200);
  assert.equal(list.body.self, admin.id);
  const me = list.body.riders.find((r) => r.id === a.id);
  assert.equal(me.email, a.email);
  assert.equal(me.name, a.email.split('@')[0]);
  assert.equal(me.role, 'rider');
  assert.equal(me.rides, 2);
  assert.equal(me.status, 'active');
  assert.equal(me.pausedAt, null);
  assert.ok(Math.abs(me.joined - Date.now()) < 60_000, 'joined just now');
  assert.ok(me.lastActive >= me.joined - 1000, 'last active: the save and the docs');
  assert.equal(list.body.riders.find((r) => r.id === admin.id).role, 'admin');
  const joined = list.body.riders.map((r) => r.joined);
  assert.deepEqual(joined, [...joined].sort((x, y) => y - x));
});

/** POST to an admin rider endpoint. */
const admin_ = (path, jar, body = {}, o = {}) => admin(path, { jar, body, ...o });

test('pause: the open session is refused on its next request, sign-in shows the paused page; resume and everything is there', async () => {
  const admin = await account('admin');
  const a = await riderWithData();
  const other = await riderWithData();
  const before = (await api('/rides', { jar: a.jar })).text;
  const p = await admin_('riders/pause', admin.jar, { id: a.id });
  assert.equal(p.status, 200);
  assert.equal(p.body.rider.status, 'paused');
  assert.ok(p.body.rider.pausedAt > 0);
  // the open session (Bluefy, say): every next request is signed out, the root is the sign-in page
  assert.deepEqual(await api('/rides', { jar: a.jar }).then((r) => [r.status, r.body.error]), [401, 'signed_out']);
  assert.equal((await api('/plan', { jar: a.jar, body: { version: 1, doc: {} } })).status, 401);
  assert.match(await w.request('/', { jar: a.jar }).then((r) => r.text()), /data-page="app-signin"/);
  assert.equal((await holdings(a.id)).sessions, 0, 'every session ended');
  // signing in again: no session, back on the root with the reason, which serves the paused page
  const s = await w.signIn({ profile: a.profile, ip: ipOf() });
  assert.equal(s.error, 'account_paused');
  assert.equal(s.session, null);
  assert.equal((await holdings(a.id)).sessions, 0, 'no session made');
  const jar = new Jar(), ip = ipOf();
  const via = new ApiSync({ fetchImpl: (url, init = {}) => w.request(url, { ...init, jar, ip, headers: { ...(init.headers || {}), origin: BASE } }) });
  const fromApp = await w.finishGoogle({ url: new URL(await via.signInUrl('/?signin=done', '/?signin=failed')), jar, ip, profile: a.profile });
  assert.deepEqual([fromApp.location.pathname, fromApp.location.searchParams.get('signin'), fromApp.error], ['/', 'failed', 'account_paused']);
  const page = await w.request(fromApp.location.pathname + fromApp.location.search);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /data-page="paused"/);
  assert.match(html, /Your account is paused/);
  assert.match(html, /Contact Agustín/);
  assert.doesNotMatch(html, /Continue with Google/, 'a plain page, not the sign-in page with an error');
  assert.match(html, /Use another Google account/, 'a way out to another Google account');
  assert.match(html, /id="signin-error" role="alert" hidden/, 'no error shown');
  // their data stays while paused; another rider is untouched
  assert.deepEqual({ ...(await holdings(a.id)), sessions: 1 }, FULL);
  assert.deepEqual(await holdings(other.id), FULL);
  assert.equal((await api('/rides', { jar: other.jar })).status, 200);
  // resume: signs in again with no invite, same account, every ride and doc there
  const r = await admin_('riders/resume', admin.jar, { id: a.id });
  assert.equal(r.body.rider.status, 'active');
  const back = await w.signIn({ profile: a.profile, ip: ipOf() });
  assert.equal(back.error, null);
  assert.equal(back.session.user.id, a.id);
  assert.equal((await api('/rides', { jar: back.jar })).text, before);
  assert.deepEqual((await api('/plan', { jar: back.jar })).body.doc, { name: 'P', days: { '2026-12-01': 'z2-60' } });
  assert.equal((await api('/notes', { jar: back.jar })).body.doc, '# notes');
  assert.equal((await api('/garage/canyon-lux-trail-cf-7', { jar: back.jar })).status, 200);
  // a session already open when the flag is set (a race with the pause): refused on its next request too
  await w.db.prepare('UPDATE "user" SET "pausedAt" = ?2 WHERE id = ?1').bind(a.id, Date.now()).run();
  assert.equal((await api('/rides', { jar: back.jar })).status, 401, 'the flag is checked on every request');
  assert.equal((await w.request('/admin', { jar: back.jar })).status, 401);
  await w.db.prepare('UPDATE "user" SET "pausedAt" = NULL WHERE id = ?1').bind(a.id).run();
  assert.equal((await api('/rides', { jar: back.jar })).status, 200);
});

test('admin delete: rider A goes entirely, rider B is untouched; the email must be typed', async () => {
  const admin = await account('admin');
  const a = await riderWithData(), b = await riderWithData();
  assert.deepEqual(await admin_('riders/delete', admin.jar, { id: a.id }).then((r) => [r.status, r.body.error]), [400, 'confirm']);
  assert.equal((await admin_('riders/delete', admin.jar, { id: a.id, email: b.email })).status, 400, "another rider's email");
  assert.deepEqual(await holdings(a.id), FULL);
  const d = await admin_('riders/delete', admin.jar, { id: a.id, email: ` ${a.email.toUpperCase()} ` });
  assert.deepEqual([d.status, d.body], [200, { deleted: a.id }]);
  assert.deepEqual(await holdings(a.id), GONE);
  assert.deepEqual(await holdings(b.id), FULL);
  assert.equal((await api(`/rides/${b.rides[1]}`, { jar: b.jar })).status, 200);
  assert.equal((await api('/me', { jar: a.jar })).status, 401);
  assert.equal((await row(a.invite)).used_by, null);
  assert.equal((await admin_('riders/delete', admin.jar, { id: a.id, email: a.email })).status, 404, 'already gone');
  const list = (await admin_('riders', admin.jar)).body.riders;
  assert.ok(!list.some((r) => r.id === a.id) && list.some((r) => r.id === b.id));
});

test('admin rider endpoints: riders get 403, signed out 401, cross-origin 403; no pausing or deleting an admin, the admin\'s own included', async () => {
  const admin = await account('admin');
  const admin2 = await account('admin');
  const a = await riderWithData();
  for (const path of ['riders', 'riders/pause', 'riders/resume', 'riders/delete']) {
    const body = { id: admin.id, email: admin.email };
    assert.deepEqual(await admin_(path, a.jar, body), { status: 403, body: { error: 'not_admin' } }, `rider ${path}`);
    assert.deepEqual(await admin_(path, undefined, body), { status: 401, body: { error: 'signed_out' } }, `signed out ${path}`);
    assert.equal((await admin_(path, admin.jar, body, { origin: 'https://evil.example' })).status, 403, `cross-origin ${path}`);
    assert.equal((await admin_(path, admin.jar, body, { method: 'GET' })).status, 405, `GET ${path}`);
  }
  for (const path of ['riders/pause', 'riders/resume', 'riders/delete']) {
    assert.deepEqual(await admin_(path, admin.jar, { id: admin.id, email: admin.email }), { status: 409, body: { error: 'self' } }, `own ${path}`);
    assert.deepEqual(await admin_(path, admin.jar, { id: admin2.id, email: admin2.email }), { status: 409, body: { error: 'admin_account' } }, `admin ${path}`);
    assert.equal((await admin_(path, admin.jar, { id: 'nobody', email: 'x@example.com' })).status, 404);
    assert.equal((await admin_(path, admin.jar, {})).status, 400);
  }
  assert.equal((await api('/me', { jar: admin.jar })).status, 200, 'the admin is still signed in');
  assert.deepEqual(await holdings(a.id), FULL, 'the rider was never touched');
  // a rider who becomes paused can't reach anything, admin endpoints included
  await w.db.prepare('UPDATE "user" SET "pausedAt" = ?2 WHERE id = ?1').bind(admin2.id, Date.now()).run();
  assert.equal((await admin_('riders', admin2.jar)).status, 401);
});

test('app client: coach notes as text (409 retried on the returned text) and delete my account against the Worker', async () => {
  const a = await account('rider');
  const s = appClient(a.jar, async (url, init) => {
    // the coach writes the notes between this client's read and its write, once
    if (url === '/api/notes' && init.method === 'POST' && !s.raced) { s.raced = true; await api('/notes', { jar: a.jar, body: { version: 1, doc: '# Program\n- coach\n' } }); }
  });
  assert.equal(await s.updateText('coach/PROGRAM.md', (t) => `${t}# Program\n`), '# Program\n', 'created from empty text');
  s.raced = false;
  assert.equal(await s.updateText('coach/PROGRAM.md', (t) => `${t}- block\n`), '# Program\n- coach\n- block\n');
  assert.equal((await api('/notes', { jar: a.jar })).body.doc, '# Program\n- coach\n- block\n');
  assert.deepEqual(await s.deleteAccount(), { ok: true, objects: 0 });
  await assert.rejects(s.me(), (e) => e.status === 401);
  assert.deepEqual(await holdings(a.id), GONE);
  const admin = await account('admin');
  await assert.rejects(appClient(admin.jar).deleteAccount(), (e) => e.status === 403 && e.body.error === 'admin_account');
});

test('account delete and the riders list stay well under 50 D1 queries', async (t) => {
  const a = await riderWithData();
  const c = countQueries(w.db);
  const auth = betterAuth(authOptions({ ...TEST_ENV, DB: c.db, RIDES: null }));
  const env = { ...TEST_ENV, DB: c.db, RIDES: await w.mf.getR2Bucket('RIDES') };
  const getSession = async (headers) => activeSession(await auth.api.getSession({ headers }));
  await auth.api.getSession({ headers: new Headers({ cookie: a.jar.header() }) });
  c.take();
  const res = await dataApi(new Request(`${BASE}/api/account/delete`, { method: 'POST', headers: { cookie: a.jar.header(), 'content-type': 'application/json', origin: BASE }, body: '{"confirm":"DELETE"}' }), env, { getSession });
  assert.equal(res.status, 200);
  const del = c.take();
  // launch session 8: four more statements in the batch (AI app tokens, codes, connections, tool-call counts)
  assert.ok(del <= 16, `delete: ${del} queries`);
  const admin = await account('admin');
  c.take();
  const list = await adminApi(new Request(`${BASE}/api/admin/riders`, { method: 'POST', headers: { cookie: admin.jar.header(), 'content-type': 'application/json', origin: BASE }, body: '{}' }), env, { getSession });
  assert.equal(list.status, 200);
  const lq = c.take();
  assert.ok(lq <= 5, `riders list: ${lq} queries`);
  t.diagnostic(`D1 queries: delete my account ${del}, riders list ${lq}`);
});

// ------------------------------------------------------------------ the admin's rodillo-data import (session 7)

const sha = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((x) => x.toString(16).padStart(2, '0')).join('');

test('import: the admin saves rides with fingerprints, reads them back; a save from the app clears its fingerprint', async () => {
  const a = await account('admin');
  const rides = [makeRide({ start: '2026-11-10T06:00:00Z', minutes: 10 }), makeRide({ start: '2026-11-11T06:00:00Z', minutes: 10, seed: 3 })];
  const texts = rides.map((r) => JSON.stringify(r));
  const prints = await Promise.all(texts.map(sha));
  const ids = rides.map((r) => r.summary.id);
  assert.deepEqual(await api('/import/rides', { jar: a.jar }).then((r) => [r.status, r.body]), [200, { prints: {} }]);
  const saved = await api('/import/rides', { jar: a.jar, body: `{"rides":[${texts.join(',')}],"prints":${JSON.stringify(prints)}}` });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.rides.map((r) => r.id), ids, 'answers the index, like a save');
  assert.deepEqual((await api('/import/rides', { jar: a.jar })).body, { prints: { [ids[0]]: prints[0], [ids[1]]: prints[1] } });
  assert.equal((await api(`/rides/${ids[0]}`, { jar: a.jar })).body.summary.id, ids[0], 'stored like any ride');
  // the app saves one of them again: no longer the import's copy, so the next import sends it again
  assert.equal((await api('/rides/save', { jar: a.jar, body: { rides: [rides[0]] } })).status, 200);
  assert.deepEqual((await api('/import/rides', { jar: a.jar })).body, { prints: { [ids[0]]: null, [ids[1]]: prints[1] } });
  // deleted rides leave the list
  await api('/rides/delete', { jar: a.jar, body: { ids: [ids[1]] } });
  assert.deepEqual((await api('/import/rides', { jar: a.jar })).body, { prints: { [ids[0]]: null } });
  // bad prints refuse the whole save
  for (const bad of [[], ['x'], ['A'.repeat(64)], [prints[0], prints[1]]]) {
    const r = await api('/import/rides', { jar: a.jar, body: { rides: [rides[1]], prints: bad } });
    assert.deepEqual([r.status, r.body.error], [400, 'bad_request'], JSON.stringify(bad));
  }
  assert.equal((await rideRows(a.id)).length, 1, 'nothing saved by the refused ones');
});

test('import: a rider gets 403 admin_only (read and write), signed out 401, cross-origin 403; nothing is written', async () => {
  const rider = await account('rider');
  const ride = makeRide({ minutes: 10 });
  const body = { rides: [ride], prints: [await sha(JSON.stringify(ride))] };
  assert.deepEqual(await api('/import/rides', { jar: rider.jar }).then((r) => [r.status, r.body]), [403, { error: 'admin_only' }]);
  assert.deepEqual(await api('/import/rides', { jar: rider.jar, body }).then((r) => [r.status, r.body]), [403, { error: 'admin_only' }]);
  assert.deepEqual(await api('/import/rides').then((r) => [r.status, r.body]), [401, { error: 'signed_out' }]);
  assert.deepEqual(await api('/import/rides', { body }).then((r) => [r.status, r.body]), [401, { error: 'signed_out' }]);
  const boss = await account('admin');
  assert.deepEqual(await api('/import/rides', { jar: boss.jar, body, origin: 'https://evil.example' }).then((r) => [r.status, r.body]), [403, { error: 'cross_origin' }]);
  assert.deepEqual(await api('/import/rides', { jar: boss.jar, body, headers: { 'content-type': 'text/plain' } }).then((r) => [r.status, r.body]), [415, { error: 'json_only' }]);
  assert.deepEqual(await rideRows(rider.id), []);
  assert.deepEqual(await rideRows(boss.id), []);
  // the role is read from D1 on every request: made a rider in the console, the admin is refused at once
  await w.db.prepare('UPDATE "user" SET role = \'rider\' WHERE id = ?1').bind(boss.id).run();
  assert.equal((await api('/import/rides', { jar: boss.jar })).status, 403);
});

test('app client: importRides / importPrints / deleteRides against the Worker, packed within the limits', async () => {
  const a = await account('admin');
  const s = appClient(a.jar);
  const docs = [0, 1, 2, 3].map((i) => makeRide({ start: `2026-10-0${i + 1}T06:00:00Z`, minutes: 60, seed: i + 1 }));
  const texts = docs.map((d) => JSON.stringify(d)), prints = await Promise.all(texts.map(sha));
  const seen = [];
  const counted = appClient(a.jar, async (url, init) => { if (init?.body) seen.push(JSON.parse(String(init.body)).rides.length); });
  const index = await counted.importRides(texts, prints);
  assert.equal(index.rides.length, 4);
  assert.ok(seen.length >= 2 && seen.every((x) => x <= LIMITS.batchRides), `saves: ${seen}`);
  assert.deepEqual(await s.importPrints(), Object.fromEntries(docs.map((d, i) => [d.summary.id, prints[i]])));
  await s.deleteRides(docs.slice(0, 3).map((d) => d.summary.id));
  assert.deepEqual(Object.keys(await s.importPrints()), [docs[3].summary.id]);
  await assert.rejects(appClient((await account('rider')).jar).importPrints(), (e) => e.status === 403 && e.body.error === 'admin_only');
});


// ------------------------------------------------------------------ the MCP server and its OAuth (launch session 8)

const MCP = `${BASE}/mcp`;
const CLAUDE_CB = 'https://claude.ai/api/mcp/auth_callback';
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const nodeCrypto = await import('node:crypto');
const s256 = (v) => nodeCrypto.createHash('sha256').update(v).digest('base64url');

/** Dynamic Client Registration, the way Claude does it (a public client). */
async function registerClient(body = {}) {
  const res = await w.request('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], ...body }) });
  return { status: res.status, body: await res.json() };
}

/** The authorization URL a client opens. */
function authorizeUrl(clientId, { challenge, redirect = CLAUDE_CB, state = 'st-1', resource = MCP, extra = {} } = {}) {
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'rodillo', ...(resource ? { resource } : {}), ...extra });
  return `/oauth/authorize?${q}`;
}

/** The consent page's ticket, and Approve or Cancel the way consent.js sends it. */
async function decide(jar, html, approve = true, origin = BASE) {
  const ticket = html.match(/id="ticket" value="([^"]+)"/)?.[1];
  const res = await w.request('/oauth/decision', { method: 'POST', jar, headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ ticket, approve }) });
  return { status: res.status, body: await res.json() };
}

/** The token endpoint, form-encoded like Claude sends it. */
async function tokenCall(params, headers = {}) {
  const res = await w.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(params).toString() });
  return { status: res.status, body: await res.json() };
}

/** A rider connects an AI app all the way: registration, consent, code, tokens. */
async function connectApp(a, { name = 'Claude', body = {} } = {}) {
  const reg = await registerClient({ client_name: name, ...body });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const verifier = b64u(nodeCrypto.randomBytes(32));
  const page = await w.request(authorizeUrl(reg.body.client_id, { challenge: s256(verifier) }), { jar: a.jar });
  assert.equal(page.status, 200);
  const d = await decide(a.jar, await page.text());
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const back = new URL(d.body.redirect);
  const tok = await tokenCall({ grant_type: 'authorization_code', code: back.searchParams.get('code'), code_verifier: verifier, client_id: reg.body.client_id, redirect_uri: CLAUDE_CB, resource: MCP });
  assert.equal(tok.status, 200, JSON.stringify(tok.body));
  return { client: reg.body, ...tok.body };
}

/** One MCP request with a token. modern: the 2026-07-28 shape with its headers. */
async function mcp(token, method, params = {}, { modern = false, id = 1, headers = {}, raw } = {}) {
  const h = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const body = { jsonrpc: '2.0', id, method, params };
  if (modern) {
    body.params = { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } };
    Object.assign(h, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method }, method === 'tools/call' ? { 'mcp-name': params.name } : {});
  } else Object.assign(h, { 'mcp-protocol-version': '2025-06-18' });
  const res = await w.request(MCP, { method: 'POST', headers: { ...h, ...headers }, body: raw ?? JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

/** A tool call's answer: { json, text, isError }. */
async function tool(token, name, args = {}, o = {}) {
  const r = await mcp(token, 'tools/call', { name, arguments: args }, o);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const c = r.body.result;
  assert.ok(c, JSON.stringify(r.body));
  const text = c.content[0].text;
  let json = null;
  try { json = JSON.parse(text); } catch { /* a plain text answer */ }
  return { json, text, isError: c.isError === true, result: c };
}

test('MCP discovery: 401 with the metadata pointer, protected resource and authorization server metadata, CORS', async () => {
  const r = await mcp(null, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('www-authenticate'), `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp", scope="rodillo"`);
  const bad = await mcp('rda_not-a-real-token-at-all', 'tools/list');
  assert.equal(bad.status, 401);
  assert.match(bad.headers.get('www-authenticate'), /error="invalid_token"/);
  for (const p of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    const res = await w.request(p);
    assert.equal(res.status, 200, p);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await res.json(), { resource: MCP, authorization_servers: [BASE], scopes_supported: ['rodillo'], bearer_methods_supported: ['header'], resource_name: 'Rodillo', resource_documentation: `${BASE}/` });
  }
  const as = await (await w.request('/.well-known/oauth-authorization-server')).json();
  assert.equal(as.issuer, BASE);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.token_endpoint_auth_methods_supported.includes('none'), 'none: CIMD clients (Claude picks CIMD only with it)');
  assert.equal(as.client_id_metadata_document_supported, true);
  assert.equal(as.authorization_response_iss_parameter_supported, true);
  for (const k of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint', 'revocation_endpoint']) assert.match(as[k], /^https:\/\/rodillo\.app\/oauth\//, k);
  const pre = await w.request('/oauth/token', { method: 'OPTIONS' });
  assert.equal(pre.status, 204);
  // the icons a client can show: the rolling pin at the root and at 512 px
  for (const p of ['/favicon.ico', '/icons/icon-512.png']) assert.equal((await w.request(p)).status, 200, p);
  // no GET stream, no sessions
  const get = await w.request(MCP, { method: 'GET', headers: { accept: 'text/event-stream' } });
  assert.equal(get.status, 405);
});

test('OAuth: registration checks redirect URIs; a secret only for confidential clients; bad requests never redirect anywhere unknown', async () => {
  for (const uris of [['http://evil.example/cb'], ['javascript:alert(1)'], ['https://a.example/cb#x'], []]) {
    const r = await registerClient({ redirect_uris: uris });
    assert.equal(r.status, 400, JSON.stringify(uris));
    assert.match(r.body.error, /invalid_redirect_uri|invalid_client_metadata/);
  }
  const pub = await registerClient();
  assert.equal(pub.status, 201);
  assert.match(pub.body.client_id, /^rdc_/);
  assert.equal(pub.body.client_secret, undefined, 'a public client gets no secret');
  const conf = await registerClient({ token_endpoint_auth_method: undefined, client_name: 'Gemini' });
  assert.equal(conf.body.token_endpoint_auth_method, 'client_secret_basic', "RFC 7591's default");
  assert.match(conf.body.client_secret, /^rds_/);
  const row = await w.db.prepare('SELECT secret_hash FROM oauth_clients WHERE id = ?1').bind(conf.body.client_id).first();
  assert.notEqual(row.secret_hash, conf.body.client_secret, 'only the hash is stored');

  const a = await account('rider');
  const ch = s256('v'.repeat(43));
  // unknown client or redirect: a page, not a redirect
  const unknown = await w.request(authorizeUrl('rdc_nope', { challenge: ch }), { jar: a.jar });
  assert.equal(unknown.status, 400);
  assert.match(await unknown.text(), /Can't connect/);
  const wrongCb = await w.request(authorizeUrl(pub.body.client_id, { challenge: ch, redirect: 'https://evil.example/cb' }), { jar: a.jar });
  assert.equal(wrongCb.status, 400);
  // the request's own problems go back to the client, with state and iss
  for (const [extra, err] of [[{ code_challenge_method: 'plain' }, 'invalid_request'], [{ response_type: 'token' }, 'unsupported_response_type']]) {
    const res = await w.request(authorizeUrl(pub.body.client_id, { challenge: ch, extra }), { jar: a.jar });
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get('location'));
    assert.equal(loc.origin + loc.pathname, CLAUDE_CB);
    assert.deepEqual([loc.searchParams.get('error'), loc.searchParams.get('state'), loc.searchParams.get('iss')], [err, 'st-1', BASE]);
  }
  const noPkce = await w.request(authorizeUrl(pub.body.client_id, { challenge: '' }), { jar: a.jar });
  assert.equal(new URL(noPkce.headers.get('location')).searchParams.get('error'), 'invalid_request');
  const otherResource = await w.request(authorizeUrl(pub.body.client_id, { challenge: ch, resource: 'https://other.example/mcp' }), { jar: a.jar });
  assert.equal(new URL(otherResource.headers.get('location')).searchParams.get('error'), 'invalid_target');
});

test('OAuth: the whole flow, signed out first; consent names the app; PKCE; single-use code; refresh rotates; revoke', async () => {
  const a = await account('rider');
  const reg = await registerClient({ client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] });
  const verifier = b64u(nodeCrypto.randomBytes(32));
  const url = authorizeUrl(reg.body.client_id, { challenge: s256(verifier), redirect: 'https://chatgpt.com/connector_platform_oauth_redirect' });
  // signed out: the sign-in step, naming the app; Continue with Google comes back to this same address
  const out = await (await w.request(url)).text();
  assert.match(out, /Sign in to connect ChatGPT/);
  assert.match(out, new RegExp(`data-back="${url.replace(/[?]/g, '\\?').replace(/&/g, '&amp;')}"`));
  assert.match(out, /src="\/consent\.js"/);
  // signed in: the consent page names the app and says what it can do, and where it goes back to
  const page = await (await w.request(url, { jar: a.jar })).text();
  assert.match(page, /Connect ChatGPT to Rodillo\?/);
  assert.match(page, /<b>ChatGPT<\/b> will be able to read your rides and change your training plan\./);
  assert.match(page, /goes back to <b>chatgpt\.com<\/b>/);
  assert.match(page, new RegExp(a.email.replace('.', '\\.')));
  assert.doesNotMatch(page, /\u2014/);
  // the decision only from this origin, signed in, with the page's own ticket
  assert.equal((await decide(a.jar, page, true, 'https://evil.example')).status, 403);
  assert.equal((await decide(new Jar(), page)).status, 401);
  const stranger = await account('rider');
  assert.equal((await decide(stranger.jar, page)).status, 400, "another rider can't approve with this page's ticket");
  const forged = page.replace(/id="ticket" value="([^".]+)\./, 'id="ticket" value="eyJ1Ijoiyyy.');
  assert.equal((await decide(a.jar, forged)).status, 400);
  // Cancel: access_denied back to the app
  const no = await decide(a.jar, page, false);
  assert.equal(new URL(no.body.redirect).searchParams.get('error'), 'access_denied');
  // Approve: a code with state and iss
  const yes = await decide(a.jar, page, true);
  const back = new URL(yes.body.redirect);
  assert.equal(back.origin + back.pathname, 'https://chatgpt.com/connector_platform_oauth_redirect');
  assert.deepEqual([back.searchParams.get('state'), back.searchParams.get('iss')], ['st-1', BASE]);
  const code = back.searchParams.get('code');
  const base = { grant_type: 'authorization_code', code, client_id: reg.body.client_id, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', resource: MCP };
  // a wrong verifier fails (and uses the code up, as it should)
  assert.equal((await tokenCall({ ...base, code_verifier: b64u(nodeCrypto.randomBytes(32)) })).body.error, 'invalid_grant');
  // a fresh code, the right verifier: tokens; the same code again: refused
  const code2 = new URL((await decide(a.jar, page, true)).body.redirect).searchParams.get('code');
  const tok = await tokenCall({ ...base, code: code2, code_verifier: verifier });
  assert.equal(tok.status, 200);
  assert.match(tok.body.access_token, /^rda_/);
  assert.match(tok.body.refresh_token, /^rdr_/);
  assert.deepEqual([tok.body.token_type, tok.body.expires_in, tok.body.scope], ['Bearer', 3600, 'rodillo']);
  assert.equal((await tokenCall({ ...base, code: code2, code_verifier: verifier })).body.error, 'invalid_grant', 'a code works once');
  assert.equal((await tokenCall({ ...base, code: 'x', code_verifier: verifier, client_id: 'rdc_other' })).status, 401);
  // the token works on /mcp
  const init = await mcp(tok.body.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chatgpt', version: '1' } });
  assert.equal(init.status, 200);
  // refresh: a new pair; the old refresh token still works within the grace (a retried answer), then the new one
  const r1 = await tokenCall({ grant_type: 'refresh_token', refresh_token: tok.body.refresh_token, client_id: reg.body.client_id, resource: MCP });
  assert.equal(r1.status, 200);
  assert.notEqual(r1.body.refresh_token, tok.body.refresh_token, 'rotated for a public client');
  const retry = await tokenCall({ grant_type: 'refresh_token', refresh_token: tok.body.refresh_token, client_id: reg.body.client_id });
  assert.equal(retry.status, 200, 'within the grace');
  // past the grace, the old one used again ends the connection (someone may have copied it)
  await w.db.prepare('UPDATE oauth_tokens SET rotated_at = rotated_at - 120000 WHERE rotated_at IS NOT NULL').run();
  const reused = await tokenCall({ grant_type: 'refresh_token', refresh_token: tok.body.refresh_token, client_id: reg.body.client_id });
  assert.equal(reused.body.error, 'invalid_grant');
  assert.equal((await mcp(r1.body.access_token, 'tools/list')).status, 401, 'the connection ended');
  // connect again, then revoke the refresh token (what Gemini does on disconnect): the connection is gone
  const again = await connectApp(a, { name: 'ChatGPT' });
  const rv = await w.request('/oauth/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: again.refresh_token, client_id: again.client.client_id }).toString() });
  assert.equal(rv.status, 200);
  assert.equal((await mcp(again.access_token, 'tools/list')).status, 401);
});

test('OAuth: a confidential client authenticates with its secret and keeps its refresh token; a wrong secret is refused', async () => {
  const a = await account('rider');
  const reg = await registerClient({ client_name: 'Gemini', token_endpoint_auth_method: 'client_secret_basic', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/rodillo'] });
  const verifier = b64u(nodeCrypto.randomBytes(32));
  const page = await (await w.request(authorizeUrl(reg.body.client_id, { challenge: s256(verifier), redirect: 'https://oauth-redirect.googleusercontent.com/r/rodillo', resource: null }), { jar: a.jar })).text();
  assert.match(page, /Connect Gemini to Rodillo/);
  const code = new URL((await decide(a.jar, page)).body.redirect).searchParams.get('code');
  const basic = (secret) => ({ authorization: `Basic ${Buffer.from(`${reg.body.client_id}:${secret}`).toString('base64')}` });
  assert.equal((await tokenCall({ grant_type: 'authorization_code', code, code_verifier: verifier }, basic('wrong'))).status, 401);
  const code2 = new URL((await decide(a.jar, page)).body.redirect).searchParams.get('code');
  const tok = await tokenCall({ grant_type: 'authorization_code', code: code2, code_verifier: verifier }, basic(reg.body.client_secret));
  assert.equal(tok.status, 200, JSON.stringify(tok.body));
  const r = await tokenCall({ grant_type: 'refresh_token', refresh_token: tok.body.refresh_token }, basic(reg.body.client_secret));
  assert.equal(r.body.refresh_token, tok.body.refresh_token, 'confidential: the same refresh token, extended');
  assert.equal((await mcp(r.body.access_token, 'tools/list')).status, 200, 'no resource sent: the token is for /mcp');
});

test('OAuth: a Client ID Metadata Document client (an https client_id) connects; a bad document is refused', async () => {
  const id = 'https://client.example/oauth/metadata.json';
  w.serve(id, { client_id: id, client_name: 'Claude', redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: 'none' });
  const a = await account('rider');
  const verifier = b64u(nodeCrypto.randomBytes(32));
  const page = await (await w.request(authorizeUrl(id, { challenge: s256(verifier) }), { jar: a.jar })).text();
  assert.match(page, /<b>Claude<\/b> will be able to read your rides and change your training plan\./);
  assert.doesNotMatch(page, /The name comes from the app itself/, 'a metadata document is the app\'s own published name');
  const code = new URL((await decide(a.jar, page)).body.redirect).searchParams.get('code');
  const tok = await tokenCall({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: id, redirect_uri: CLAUDE_CB, resource: MCP });
  assert.equal(tok.status, 200);
  const wrong = 'https://client.example/oauth/wrong.json';
  w.serve(wrong, { client_id: 'https://somewhere.else/x.json', client_name: 'X', redirect_uris: [CLAUDE_CB] });
  assert.equal((await w.request(authorizeUrl(wrong, { challenge: s256(verifier) }), { jar: a.jar })).status, 400);
  // Claude Code's loopback redirect: any port matches the registered loopback URI, and the page warns
  const cli = 'https://client.example/oauth/cli.json';
  w.serve(cli, { client_id: cli, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'] });
  const local = await (await w.request(authorizeUrl(cli, { challenge: s256(verifier), redirect: 'http://localhost:53412/callback' }), { jar: a.jar })).text();
  assert.match(local, /runs on your own computer/);
  assert.equal((await w.request(authorizeUrl(cli, { challenge: s256(verifier), redirect: 'http://localhost:53412/other' }), { jar: a.jar })).status, 400);
});

test('MCP protocol: initialize (2025 clients, no session), tools/list with annotations, server/discover and header checks (2026-07-28)', async () => {
  const a = await account('rider');
  const t = (await connectApp(a)).access_token;
  const init = await mcp(t, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } });
  assert.equal(init.status, 200);
  assert.equal(init.headers.get('mcp-session-id'), null, 'stateless: no session');
  const r = init.body.result;
  assert.equal(r.protocolVersion, '2025-06-18');
  assert.deepEqual([r.serverInfo.name, r.serverInfo.title], ['rodillo', 'Rodillo']);
  assert.ok(r.serverInfo.icons.some((i) => i.src === `${BASE}/icons/icon-512.png` && i.sizes[0] === '512x512'));
  assert.ok(r.instructions.length < 1500, `instructions ${r.instructions.length} characters`);
  assert.match(r.instructions, /call get_briefing first/);
  assert.match(r.instructions, /Leave them alone in any other conversation/);
  assert.doesNotMatch(r.instructions, /Claude|ChatGPT|Gemini|\u2014/);
  assert.equal((await mcp(t, 'initialize', { protocolVersion: '2024-11-05' })).body.result.protocolVersion, '2025-11-25', 'an older ask gets the newest legacy one');
  assert.equal((await mcp(t, 'notifications/initialized', {}, { raw: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status, 202);
  const list = (await mcp(t, 'tools/list')).body.result.tools;
  assert.deepEqual(list.map((x) => x.name), ['get_briefing', 'get_rides', 'get_ride', 'training_load', 'list_workouts', 'get_plan', 'set_days', 'add_workout', 'set_ftp', 'get_notes', 'log_change']);
  for (const x of list) {
    assert.equal(typeof x.annotations.readOnlyHint, 'boolean', x.name);
    assert.equal(x.annotations.destructiveHint, !x.annotations.readOnlyHint, x.name);
    assert.ok(x.title && x.description && x.inputSchema.type === 'object', x.name);
  }
  const writes = list.filter((x) => !x.annotations.readOnlyHint).map((x) => x.name);
  assert.deepEqual(writes, ['set_days', 'add_workout', 'set_ftp', 'log_change']);
  assert.equal((await mcp(t, 'ping')).status, 200);
  assert.equal((await mcp(t, 'resources/list')).body.error.code, -32601);
  // 2026-07-28: per-request _meta and headers
  const disc = await mcp(t, 'server/discover', {}, { modern: true });
  assert.equal(disc.status, 200);
  assert.ok(disc.body.result.supportedVersions.includes('2026-07-28'));
  assert.equal(disc.body.result.resultType, 'complete');
  assert.equal(disc.body.result._meta['io.modelcontextprotocol/serverInfo'].title, 'Rodillo');
  const ml = await mcp(t, 'tools/list', {}, { modern: true });
  assert.equal(ml.body.result.tools.length, 11);
  assert.equal(ml.body.result.cacheScope, 'public');
  const mismatch = await mcp(t, 'tools/list', {}, { modern: true, headers: { 'mcp-method': 'tools/call' } });
  assert.deepEqual([mismatch.status, mismatch.body.error.code], [400, -32020]);
  const noName = await mcp(t, 'tools/call', { name: 'get_notes', arguments: {} }, { modern: true, headers: { 'mcp-name': 'get_rides' } });
  assert.deepEqual([noName.status, noName.body.error.code], [400, -32020]);
  const b64name = await mcp(t, 'tools/call', { name: 'get_notes', arguments: {} }, { modern: true, headers: { 'mcp-name': `=?base64?${Buffer.from('get_notes').toString('base64')}?=` } });
  assert.equal(b64name.status, 200, 'a Base64 sentinel header is decoded');
  const old = await mcp(t, 'tools/list', {}, { modern: true, headers: { 'mcp-protocol-version': '1999-01-01' } });
  assert.equal(old.body.error.code, -32020);
  const unknownMethod = await mcp(t, 'nope/nope', {}, { modern: true });
  assert.deepEqual([unknownMethod.status, unknownMethod.body.error.code], [404, -32601]);
  assert.equal((await mcp(t, 'tools/list', {}, { headers: { origin: 'null' } })).status, 403);
  assert.equal((await mcp(t, 'tools/call', { name: 'drop_tables', arguments: {} })).body.error.code, -32602);
});

/** A rider with rides, a plan, coach notes and a coach workout, connected to an AI app. */
async function coachedRider() {
  const a = await account('rider');
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });
  const day = (n) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const rides = [-6, -4, -2, -1].map((n, i) => makeRide({ start: `${day(n)}T12:00:00Z`, minutes: 25, seed: i + 2, name: `Ride ${i}` }));
  rides[3].summary.workoutId = 'z2-45';
  assert.equal((await api('/rides/save', { jar: a.jar, body: { rides } })).status, 200);
  const plan = {
    name: 'Block 1: climbing', ftp: 230, ftpSetAt: '2026-11-01T10:00:00.000Z', ftpSource: 'ramp test 2026-11-01', maxMinutes: 60,
    days: { [day(-1)]: 'z2-45', [day(0)]: 'vo2-4x4-108', [day(1)]: 'rest', [day(2)]: 'z2-60', [day(3)]: 'strength' },
    notes: { [day(0)]: 'Hold the last rep.' }, optional: [day(2)], daily: { [day(0)]: { action: 'kept', reason: 'Form is fine.' } },
    settings: { timeZone: 'America/Santiago', riderKg: 70 }, settingsSetAt: { timeZone: '2026-11-30T10:00:00.000Z', riderKg: '2026-11-30T10:00:00.000Z' },
  };
  assert.equal((await api('/plan', { jar: a.jar, body: { version: 0, doc: plan } })).status, 200);
  const notes = '# Training program\n\n## Their rules\n- Rides Tue, Thu, Sat.\n- 60 min on weekdays.\n\n## Goal\nClimb Farellones in March.\n\n## The block\nBlock 1, 4 weeks.\n\n## Change log\n- 2026-11-01: block written.\n';
  assert.equal((await api('/notes', { jar: a.jar, body: { version: 0, doc: notes } })).status, 200);
  const coachW = { version: 1, workouts: [{ id: 'coach-z2-50', name: 'Zone 2, 50 min', tags: ['z2'], steps: [{ dur: 3000, power: 0.65 }] }] };
  assert.equal((await api('/workouts', { jar: a.jar, body: { version: 0, doc: coachW } })).status, 200);
  const conn = await connectApp(a);
  return { ...a, token: conn.access_token, conn, today, day, rides: rides.map((r) => r.summary), plan, notes };
}
const planOf = async (a) => (await api('/plan', { jar: a.jar })).body;

test('tools: get_briefing has the rules, the week, Fitness / Fatigue / Form as the app shows them, the last rides and FTP', async () => {
  const a = await coachedRider();
  const { json: b } = await tool(a.token, 'get_briefing');
  assert.equal(b.today, a.today, "today in the rider's zone (Santiago)");
  assert.equal(b.timeZone, 'America/Santiago');
  assert.equal(b.timeZoneNote, undefined);
  assert.match(b.notes.rules, /Tue, Thu, Sat/);
  assert.match(b.notes.goal, /Farellones/);
  assert.match(b.notes.block, /4 weeks/);
  assert.deepEqual(b.notes.recentChanges, ['2026-11-01: block written.']);
  assert.equal(b.todayAndNext7.length, 8);
  assert.deepEqual(b.todayAndNext7[0].plan.id, 'vo2-4x4-108');
  assert.equal(b.todayAndNext7[0].note, 'Hold the last rep.');
  assert.equal(b.todayAndNext7[0].coachDecision.action, 'kept');
  assert.equal(b.todayAndNext7[1].plan, 'rest');
  assert.equal(b.todayAndNext7[2].optional, true);
  assert.deepEqual([b.plan.ftp, b.plan.ftpSetAt, b.plan.ftpSource, b.plan.maxMinutes], [230, '2026-11-01T10:00:00.000Z', 'ramp test 2026-11-01', 60]);
  // the same numbers the Training tab computes from the same rides (js/stats.js, start of today)
  const { loadSeries, loadNow } = await import('../../js/stats.js');
  const want = loadNow(loadSeries(a.rides, new Date(`${a.today}T12:00`), 120).at(-1));
  assert.deepEqual([b.load.fitness, b.load.fatigue, b.load.form], [want.fitness, want.fatigue, want.form]);
  assert.equal(b.lastRides.length, 4);
  assert.match(b.lastRides[0], /^\d{4}-\d{2}-\d{2}T\d{4} · Ride 3 · workout z2-45 · 25 min · TSS \d+/);
  assert.equal(b.status.isNew, false);
  assert.equal(b.newRider, undefined);
  assert.ok(JSON.stringify(b).length < 6000, `briefing ${JSON.stringify(b).length} characters`);
});

test('tools: get_briefing for a brand-new rider with an empty plan gives what the interview and a first block need', async () => {
  const a = await account('rider');
  // the app's first load made the starter plan (version 0) and nothing else
  assert.equal((await api('/plan', { jar: a.jar, body: { version: 0, doc: { name: 'My plan', ftp: 150, days: {}, setup: 'new' } } })).status, 200);
  const t = (await connectApp(a)).access_token;
  const { json: b } = await tool(t, 'get_briefing');
  assert.equal(b.timeZone, 'America/Chicago');
  assert.match(b.timeZoneNote, /hasn't sent a time zone yet/);
  assert.deepEqual([b.status.isNew, b.status.rides, b.status.plan], [true, 0, 'empty']);
  assert.match(b.newRider.why, /no rides yet, empty plan/);
  assert.ok(b.newRider.interview.some((q) => /Goal/.test(q)) && b.newRider.interview.some((q) => /longest weekday ride/.test(q)));
  assert.ok(b.newRider.coachDefaults.some((q) => /ramp-test first/.test(q)));
  assert.match(b.newRider.then, /set_days/);
  assert.deepEqual([b.load.fitness, b.load.fatigue, b.load.form], [0, 0, 0]);
  assert.deepEqual(b.lastRides, []);
  assert.ok(b.todayAndNext7.every((d) => d.plan === null));
  // and it can build the block: the library is there, and a first week writes and passes the plan check
  const lib = (await tool(t, 'list_workouts', { source: 'library' })).json;
  assert.ok(lib.workouts.some((x) => x.id === 'ramp-test') && lib.workouts.some((x) => x.id === 'z2-60'));
  const w = await tool(t, 'set_days', { days: [{ date: b.today, workout: 'ramp-test', note: 'Easy day before.' }, { date: b.todayAndNext7[2].date, workout: 'z2-60' }] });
  assert.equal(w.isError, false, w.text);
  const p = await planOf(a);
  assert.equal(p.doc.setup, 'new', "the app's first-run setup still shows");
  assert.equal(p.doc.days[b.today], 'ramp-test');
});

test('tools: get_rides, get_ride (summary and intervals, no streams), training_load, list_workouts, get_plan, get_notes', async () => {
  const a = await coachedRider();
  const rs = (await tool(a.token, 'get_rides', { limit: 2 })).json;
  assert.deepEqual([rs.total, rs.shown, rs.rides.length], [4, 2, 2]);
  assert.ok(rs.rides[0] > rs.rides[1], 'newest first');
  assert.equal((await tool(a.token, 'get_rides', { since: a.day(-2) })).json.total, 2);
  const one = (await tool(a.token, 'get_ride', { id: a.rides[0].id })).json;
  assert.equal(one.id, a.rides[0].id);
  assert.ok(Array.isArray(one.intervals));
  assert.equal(one.streams, undefined);
  assert.ok(JSON.stringify(one).length < 20_000);
  assert.equal((await tool(a.token, 'get_ride', { id: '2020-01-01T0000' })).isError, true);
  const tl = (await tool(a.token, 'training_load', { days: 14 })).json;
  assert.equal(tl.series.rows.length, 7, 'from the first ride (6 days ago) to today: no rows before any ride');
  assert.equal(tl.series.rows.at(-1).date, a.today);
  assert.equal(tl.weekly.length, 8);
  assert.deepEqual(Object.keys(tl.timeInZonesMinutes.last28Days), ['Z1', 'Z2', 'Z3', 'Z4', 'Z5', 'Z6', 'Z7']);
  assert.equal(tl.compliance.planDone28.done, 1, 'z2-45 yesterday, ridden as planned');
  assert.ok(tl.powerCurve90Days['1200s'] > 0);
  const lw = (await tool(a.token, 'list_workouts')).json;
  const coach = lw.workouts.find((x) => x.id === 'coach-z2-50');
  assert.deepEqual([coach.source, coach.minutes, coach.mode], ['coach', 50, 'ERG']);
  assert.ok(lw.workouts.find((x) => x.id === 'vo2-4x4-108').hard);
  assert.ok((await tool(a.token, 'list_workouts', { tag: 'vo2' })).json.workouts.every((x) => x.tags.includes('vo2')));
  const gp = (await tool(a.token, 'get_plan', { from: a.day(-1), to: a.day(3) })).json;
  assert.equal(gp.days.length, 5);
  assert.deepEqual(gp.days[0].ridden, ['z2-45']);
  assert.equal(gp.days[4].plan, 'strength');
  assert.equal((await tool(a.token, 'get_plan', { from: 'tomorrow' })).isError, true);
  assert.equal((await tool(a.token, 'get_notes')).text, a.notes);
});

test('tools: set_days writes, runs the plan check (unknown id, over maxMinutes, bad date) and an undo restores the plan exactly', async () => {
  const a = await coachedRider();
  const before = await planOf(a);
  const unknown = await tool(a.token, 'set_days', { days: [{ date: a.day(5), workout: 'vo2-99x99' }] });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /Plan check failed, nothing was written: plan \d{4}-\d{2}-\d{2}: unknown workout "vo2-99x99"/);
  const long = await tool(a.token, 'set_days', { days: [{ date: a.day(5), workout: 'z2-90' }] });
  assert.match(long.text, /z2-90 is 90 min, over the 60-min cap/);
  for (const bad of [{ date: '2026-02-30', workout: 'z2-60' }, { date: a.day(500), workout: 'z2-60' }, { date: a.day(1), workout: 5 }]) {
    assert.equal((await tool(a.token, 'set_days', { days: [bad] })).isError, true, JSON.stringify(bad));
  }
  assert.deepEqual(await planOf(a), before, 'refused writes change nothing');
  // a real change: move today's VO2 to tomorrow, rest today, drop today's note, a new optional day
  const w1 = await tool(a.token, 'set_days', { days: [
    { date: a.day(0), workout: 'rest', note: null, replace: true, decision: { action: 'moved', reason: 'Legs heavy: VO2 to tomorrow.' } }, { date: a.day(1), workout: 'vo2-4x4-108', note: 'Moved from yesterday.', replace: true },
    { date: a.day(4), workout: 'coach-z2-50', optional: true }, { date: a.day(3), workout: null, replace: true },
  ] });
  assert.equal(w1.isError, false, w1.text);
  assert.deepEqual(w1.json.replaced, [
    { date: a.day(0), workout: 'vo2-4x4-108', note: 'Hold the last rep.', optional: false, decision: { action: 'kept', reason: 'Form is fine.' }, replace: true },
    { date: a.day(1), workout: 'rest', note: null, optional: false, decision: null, replace: true },
    { date: a.day(4), workout: null, note: null, optional: false, decision: null, replace: true },
    { date: a.day(3), workout: 'strength', note: null, optional: false, decision: null, replace: true },
  ]);
  const mid = (await planOf(a)).doc;
  assert.deepEqual([mid.days[a.day(0)], mid.days[a.day(1)], mid.days[a.day(4)], mid.days[a.day(3)]], ['rest', 'vo2-4x4-108', 'coach-z2-50', undefined]);
  assert.ok(mid.optional.includes(a.day(4)));
  assert.deepEqual(mid.daily[a.day(0)], { action: 'moved', reason: 'Legs heavy: VO2 to tomorrow.' }, 'the coach decision Today shows');
  assert.equal((await tool(a.token, 'set_days', { days: [{ date: a.day(0), workout: 'rest', decision: { action: 'maybe', reason: 'x' } }] })).isError, true);
  assert.deepEqual(mid.settings, before.doc.settings, 'the app\'s keys are kept');
  // undo: the replaced days, sent back
  assert.equal((await tool(a.token, 'set_days', { days: w1.json.replaced })).isError, false);
  const after = (await planOf(a)).doc;
  assert.deepEqual({ days: after.days, notes: after.notes, optional: after.optional }, { days: before.doc.days, notes: before.doc.notes, optional: before.doc.optional });
  assert.deepEqual(after, { ...before.doc }, 'the plan is exactly as before');
});

test('tools: several sessions a day: an easy spin added to the strength day, a hard ride over it refused without replace: true, both shown, undo restores the day exactly', async () => {
  const a = await coachedRider();
  const before = await planOf(a);
  const k = a.day(3); // the strength day
  // add an easy spin alongside the strength: no replace needed
  const add = await tool(a.token, 'set_days', { days: [{ date: k, add: 'z2-45', note: 'Easy spin after the gym.' }] });
  assert.equal(add.isError, false, add.text);
  assert.deepEqual(add.json.replaced, [{ date: k, workout: 'strength', note: null, optional: false, decision: null, replace: true }]);
  assert.deepEqual((await planOf(a)).doc.days[k], ['strength', 'z2-45'], 'stored as a list, strength first');
  const gp = (await tool(a.token, 'get_plan', { from: k, to: k })).json.days[0];
  assert.equal(gp.plan[0], 'strength');
  assert.deepEqual([gp.plan[1].id, gp.plan[1].minutes, gp.plan[1].hard], ['z2-45', 45, false]);
  assert.equal(gp.note, 'Easy spin after the gym.');
  const brief = (await tool(a.token, 'get_briefing')).json;
  assert.deepEqual(brief.todayAndNext7.find((d) => d.date === k).plan.map((x) => x.id || x), ['strength', 'z2-45']);
  assert.equal(brief.todayAndNext7.find((d) => d.date === a.day(2)).plan.id, 'z2-60', 'a one-entry day reads as before');
  // a hard ride onto that day: refused without the rider's yes, nothing written
  const hard = await tool(a.token, 'set_days', { days: [{ date: k, workout: 'vo2-4x4-108' }] });
  assert.equal(hard.isError, true);
  assert.match(hard.text, new RegExp(`Nothing was written: ${k} has strength \\+ z2-45: this would replace strength and z2-45\\. Ask the rider first, then send replace: true`));
  assert.deepEqual((await planOf(a)).doc.days[k], ['strength', 'z2-45']);
  // the day rules come back in checkPlan's words
  for (const [entry, why] of [['strength', /"strength" twice, at most once a day/], ['z2-90', /z2-90 is 90 min, over the 60-min cap/], ['rest', /"rest" can't share a day/]]) {
    const r = await tool(a.token, 'set_days', { days: [{ date: k, add: entry }] });
    assert.equal(r.isError, true, entry);
    assert.match(r.text, why);
  }
  assert.match((await tool(a.token, 'set_days', { days: [{ date: k, workouts: ['z2-45', 'z2-45', 'strength', 'z2-45'] }] })).text, /workouts is the day's whole list, 1 to 3 entries/);
  // with the rider's yes: replaced, and what it replaced is the list
  const yes = await tool(a.token, 'set_days', { days: [{ date: k, workout: 'vo2-4x4-108', replace: true }] });
  assert.equal(yes.isError, false, yes.text);
  assert.deepEqual(yes.json.replaced, [{ date: k, workouts: ['strength', 'z2-45'], note: 'Easy spin after the gym.', optional: false, decision: null, replace: true }]);
  assert.equal((await planOf(a)).doc.days[k], 'vo2-4x4-108');
  // remove one entry of a list
  await tool(a.token, 'set_days', { days: yes.json.replaced });
  assert.match((await tool(a.token, 'set_days', { days: [{ date: k, remove: 'z2-45' }] })).text, /this would replace z2-45/);
  const rm = await tool(a.token, 'set_days', { days: [{ date: k, remove: 'z2-45', replace: true }] });
  assert.equal((await planOf(a)).doc.days[k], 'strength');
  assert.equal((await tool(a.token, 'set_days', { days: rm.json.replaced })).isError, false);
  // undo, newest first: back to the list, then back to strength alone; the plan is exactly as it was
  assert.deepEqual((await planOf(a)).doc.days[k], ['strength', 'z2-45']);
  assert.equal((await tool(a.token, 'set_days', { days: add.json.replaced })).isError, false);
  assert.deepEqual((await planOf(a)).doc, before.doc, 'the plan is exactly as before');
});

test('tools: a write racing an app write keeps both; set_ftp and add_workout return what they replaced; log_change appends', async () => {
  const a = await coachedRider();
  const { update } = await import('../src/tools.js');
  const appWrite = async () => {
    const cur = await planOf(a);
    return api('/plan', { jar: a.jar, body: { version: cur.version, doc: { ...cur.doc, settings: { ...cur.doc.settings, riderKg: 71 } } } });
  };
  // a tool's write, with the app's settings sync landing between its read and its write (the doc's version moves on)
  const realDB = w.db;
  let hooked = false;
  const racingDb = new Proxy(realDB, {
    get(t, k) {
      if (k !== 'prepare') return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
      return (sql) => {
        const st = t.prepare(sql);
        if (!hooked && /^UPDATE docs SET body/.test(sql)) {
          hooked = true;
          return { bind: (...args) => ({ first: async () => { assert.equal((await appWrite()).status, 200); return st.bind(...args).first(); } }) };
        }
        return st;
      };
    },
  });
  let applied = 0;
  const res = await update({ DB: racingDb }, a.id, 'plan', Date.now(), (plan) => {
    applied++;
    return { doc: { ...plan, days: { ...plan.days, [a.day(9)]: 'vo2-5x4-110' } }, result: 'done' };
  });
  assert.deepEqual(res, { result: 'done' });
  assert.equal(applied, 2, 'the conflict made the tool apply its change again, on the newer plan');
  const p = (await planOf(a)).doc;
  assert.equal(p.days[a.day(9)], 'vo2-5x4-110', "the tool's change");
  assert.equal(p.settings.riderKg, 71, "the app's change");

  // set_ftp: the old value comes back for an undo
  const f = await tool(a.token, 'set_ftp', { watts: 241, source: 'ramp test today' });
  assert.deepEqual(f.json.replaced, { ftp: 230, setAt: '2026-11-01T10:00:00.000Z', source: 'ramp test 2026-11-01' });
  const fp = (await planOf(a)).doc;
  assert.deepEqual([fp.ftp, fp.ftpSource], [241, 'ramp test today']);
  assert.equal((await tool(a.token, 'set_ftp', { watts: 20, source: 'x' })).isError, true);
  // add_workout: coach- ids only, never a library or Mine id; checked by the workout engine; undo by remove
  const wk = { id: 'coach-sweetspot-2x20', name: 'Sweet spot 2 x 20', tags: ['threshold'], steps: [{ dur: 600, from: 0.5, to: 0.75 }, { repeat: 2, steps: [{ dur: 1200, power: 0.9 }, { dur: 300, power: 0.55 }] }, { dur: 300, power: 0.5 }] };
  const add = await tool(a.token, 'add_workout', { workout: wk });
  assert.equal(add.isError, false, add.text);
  assert.deepEqual([add.json.saved.minutes, add.json.replaced], [65, null]);
  assert.match(add.json.undo, /remove: true/);
  for (const [bad, why] of [[{ ...wk, id: 'z2-60' }, /must start with "coach-"/], [{ ...wk, id: 'coach-x', steps: [] }, /steps/], [{ ...wk, id: 'coach-y', steps: [{ power: 0.9 }] }, /dur/]]) {
    const r2 = await tool(a.token, 'add_workout', { workout: bad });
    assert.equal(r2.isError, true, JSON.stringify(bad));
    assert.match(r2.text, why);
  }
  const lib = (await api('/workouts', { jar: a.jar })).body.doc.workouts;
  assert.deepEqual(lib.map((x) => x.id), ['coach-z2-50', 'coach-sweetspot-2x20'], 'no library id was ever written');
  const rm = await tool(a.token, 'add_workout', { id: 'coach-sweetspot-2x20', remove: true });
  assert.equal(rm.isError, false, rm.text);
  assert.deepEqual((await api('/workouts', { jar: a.jar })).body.doc.workouts.map((x) => x.id), ['coach-z2-50']);
  assert.equal((await tool(a.token, 'add_workout', { id: 'z2-60', remove: true })).isError, true);
  // log_change: one dated line under the change log, with the app's name
  const lg = await tool(a.token, 'log_change', { text: 'Moved VO2 to tomorrow:\nlegs tired.' });
  assert.match(lg.json.appended, new RegExp(`^- ${a.today}: Moved VO2 to tomorrow: legs tired\\. \\(Claude\\)$`));
  const notes = (await api('/notes', { jar: a.jar })).body.doc;
  assert.ok(notes.startsWith(a.notes.trimEnd()));
  assert.match(notes, /## Change log\n- 2026-11-01: block written\.\n- \d{4}-\d{2}-\d{2}: Moved VO2/);
});

test('tools: rider A\'s token never reaches rider B; Settings > Account lists apps and Disconnect ends them', async () => {
  const a = await coachedRider(), b = await coachedRider();
  // B's ride id through A's token: not found; A's briefing is A's
  assert.equal((await tool(a.token, 'get_ride', { id: b.rides[0].id })).isError, a.rides[0].id !== b.rides[0].id);
  await tool(b.token, 'set_days', { days: [{ date: b.day(10), workout: 'z2-60' }] });
  assert.equal((await planOf(a)).doc.days[a.day(10)], undefined);
  await tool(a.token, 'log_change', { text: 'A only' });
  assert.doesNotMatch((await api('/notes', { jar: b.jar })).body.doc, /A only/);
  // the list in Settings > Account, by name
  const list = await api('/connections', { jar: a.jar });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.connections.map((c) => c.name), ['Claude']);
  const id = list.body.connections[0].id;
  assert.equal((await api('/connections', {})).status, 401);
  // B can't disconnect A's app; a cross-origin disconnect is refused
  assert.equal((await api('/connections/disconnect', { jar: b.jar, body: { id } })).status, 404);
  assert.equal((await api('/connections/disconnect', { jar: a.jar, body: { id }, origin: 'https://evil.example' })).status, 403);
  assert.equal((await tool(a.token, 'get_notes')).isError, false);
  assert.deepEqual((await api('/connections/disconnect', { jar: a.jar, body: { id } })).body, { ok: true });
  assert.equal((await mcp(a.token, 'tools/list')).status, 401, 'the token ends at once');
  assert.equal((await tokenCall({ grant_type: 'refresh_token', refresh_token: a.conn.refresh_token, client_id: a.conn.client.client_id })).body.error, 'invalid_grant');
  assert.deepEqual((await api('/connections', { jar: a.jar })).body.connections, []);
  assert.equal((await mcp(b.token, 'tools/list')).status, 200, "B's app still works");
});

test('tools: a paused rider\'s token is refused (and refresh); a deleted rider\'s tokens are gone and B keeps everything', async () => {
  const a = await coachedRider(), b = await coachedRider();
  const boss = await account('admin');
  assert.equal((await admin('riders/pause', { jar: boss.jar, body: { id: a.id } })).status, 200);
  assert.equal((await mcp(a.token, 'tools/list')).status, 401);
  assert.equal((await tokenCall({ grant_type: 'refresh_token', refresh_token: a.conn.refresh_token, client_id: a.conn.client.client_id })).body.error, 'invalid_grant');
  assert.equal((await admin('riders/resume', { jar: boss.jar, body: { id: a.id } })).status, 200);
  assert.equal((await mcp(a.token, 'tools/list')).status, 200, 'resumed: the connection works again');
  // delete A: every token, code, grant and count goes; B's stay and work
  await tool(a.token, 'get_notes');
  await tool(b.token, 'get_notes');
  const count = async (uid) => Object.fromEntries(await Promise.all(['oauth_tokens', 'oauth_codes', 'oauth_grants', 'mcp_usage'].map(async (t) => [t, (await w.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = ?1`).bind(uid).first()).n])));
  const bBefore = await count(b.id);
  assert.ok(bBefore.oauth_tokens >= 2 && bBefore.oauth_grants === 1 && bBefore.mcp_usage === 1);
  assert.equal((await admin('riders/delete', { jar: boss.jar, body: { id: a.id, email: a.email } })).status, 200, 'the admin\'s Delete (pausing ended A\'s own sessions)');
  assert.deepEqual(await count(a.id), { oauth_tokens: 0, oauth_codes: 0, oauth_grants: 0, mcp_usage: 0 });
  assert.equal((await mcp(a.token, 'tools/list')).status, 401);
  assert.deepEqual(await count(b.id), bBefore);
  assert.equal((await tool(b.token, 'get_briefing')).isError, false);
});

test('tools: the daily cap of 500 calls answers plainly; it counts only tool calls', async () => {
  const a = await coachedRider();
  const day = new Date().toISOString().slice(0, 10);
  await w.db.prepare('INSERT INTO mcp_usage (user_id, day, calls) VALUES (?1, ?2, 499) ON CONFLICT (user_id, day) DO UPDATE SET calls = 499').bind(a.id, day).run();
  assert.equal((await tool(a.token, 'get_notes')).isError, false, 'the 500th call works');
  await mcp(a.token, 'tools/list');
  const over = await tool(a.token, 'get_notes');
  assert.equal(over.isError, true);
  assert.match(over.text, /daily limit of 500 tool calls is used up for today/);
  assert.equal((await w.db.prepare('SELECT calls FROM mcp_usage WHERE user_id = ?1 AND day = ?2').bind(a.id, day).first()).calls, 501, 'tools/list did not count');
});

test('tools: get_briefing and set_days stay well under 50 D1 queries, and the briefing is cheap on CPU with a year of rides', async (t) => {
  const a = await coachedRider();
  const c = countQueries(w.db);
  const env = { ...TEST_ENV, DB: c.db, RIDES: await w.mf.getR2Bucket('RIDES'), ASSETS: { fetch: (req) => w.request(new URL(req.url).pathname) } };
  const { mcpApi } = await import('../src/mcp.js');
  const call = async (name, args) => {
    const res = await mcpApi(new Request(MCP, { method: 'POST', headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), env);
    const j = await res.json();
    assert.equal(j.result.isError, false, JSON.stringify(j));
    return c.take();
  };
  const seen = [];
  for (const [name, args] of [['get_briefing', {}], ['training_load', {}], ['set_days', { days: [{ date: a.day(12), workout: 'z2-60' }] }], ['log_change', { text: 'x' }], ['get_ride', { id: a.rides[0].id }]]) {
    const q = await call(name, args);
    seen.push(`${name} ${q}`);
    assert.ok(q <= 10, `${name}: ${q} queries`);
  }
  t.diagnostic(`D1 queries per tool call (token check and count included): ${seen.join(', ')}`);
  // CPU: the briefing over a year of rides (365 summaries) and a plan of 200 days
  const { briefing, buildLibrary } = await import('../src/coach.js');
  const lib = JSON.parse(fs.readFileSync(new URL('../.site/workouts/library.json', import.meta.url), 'utf8')).workouts;
  const rides = Array.from({ length: 365 }, (_, i) => ({ ...a.rides[i % 4], id: `${new Date(Date.UTC(2025, 11, 1) + i * 864e5).toISOString().slice(0, 10)}T0700` }));
  const plan = { ...a.plan, days: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [new Date(Date.UTC(2026, 5, 1) + i * 864e5).toISOString().slice(0, 10), 'z2-60'])) };
  const summaries = rides.map((r) => JSON.stringify(r));
  const cpu = cpuMs(() => briefing({ plan, notes: a.notes, rides: summaries.map((s) => JSON.parse(s)), lib: buildLibrary(lib, [], []), now: Date.now() }));
  t.diagnostic(`get_briefing, a year of rides: ${cpu.median.toFixed(2)} ms (cold ${cpu.cold.toFixed(2)})`);
  assert.ok(cpu.low < 6, `briefing: ${cpu.low} ms`);
});

test('app client: connections and disconnectApp against the Worker (Settings > Account), as test/fake-api.mjs answers', async () => {
  const a = await coachedRider();
  const s = appClient(a.jar);
  const list = await s.connections();
  assert.deepEqual(list.map((c) => c.name), ['Claude']);
  assert.ok(list[0].connectedAt > 0);
  assert.equal(list[0].usedAt, null, 'not used yet');
  await tool(a.token, 'get_notes');
  assert.ok((await s.connections())[0].usedAt > 0, 'a tool call marks it used');
  assert.deepEqual(await s.disconnectApp(list[0].id), { ok: true });
  assert.equal(await s.disconnectApp(list[0].id), null, 'already gone: 404, read as nothing there');
  assert.deepEqual(await s.connections(), []);
  await assert.rejects(s.disconnectApp('not an id'), (e) => e.status === 400);
});
