// The invite gate end to end, on the real Worker bundle in workerd (test/harness.mjs): local D1, fake Google.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { BASE, Jar, STAMP, startWorker } from './harness.mjs';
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
    assert.equal((await bare.request('/')).status, 200, 'the app is static: it loads without secrets');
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
  return { jar: r.jar, id: r.session.user.id, email: p.email };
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

test('the app is served at the root with one build stamp, next to /join, /admin and /api/auth', async () => {
  const root = await w.request('/');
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
  const idx = await (await w.request('/workouts/index.json')).json();
  for (const f of idx.workouts) assert.equal((await w.request(`/workouts/${f}`)).status, 200, f);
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
