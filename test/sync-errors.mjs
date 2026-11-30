// js/api-sync.js when the Rodillo API says no: signed out (401), a stale version (409: the coach or another device wrote
// first), a save bigger than the server's limits (413), server errors, things that aren't there (404). These paths guard
// the rider's ride history and plan. Runs against test/fake-api.mjs; server/test/worker.mjs repeats the core of it
// against the real Worker.
import assert from 'node:assert/strict';
import { ApiSync, PLAN_PATH, MINE_PATH, WORKOUTS_PATH, NOTES_PATH, TRIES, REPACKS, DEFAULT_LIMITS, apiPath, packBatches, tooBig } from '../js/api-sync.js';
import { fakeApi, LIMITS } from './fake-api.mjs';

let n = 0;
const ok = (name) => { n++; console.log('ok -', name); };
const client = (api, o = {}) => new ApiSync({ fetchImpl: api.fetchImpl, ...o });
const gets = (api, path) => api.state.calls.filter((c) => c === `GET ${path}`).length;
/** A ride file of about `kb` KB of JSON, id from the day of November. */
const ride = (day, kb = 90, name = 'Ride') => ({ summary: { id: `2026-11-${String(day).padStart(2, '0')}T1800`, name, start: `2026-11-${String(day).padStart(2, '0')}T18:00:00Z` }, intervals: [], streams: { power: Array(Math.round(kb * 1024 / 4)).fill(200) } });

// paths: the rodillo-data names the callers use, mapped to endpoints
{
  assert.deepEqual(apiPath(PLAN_PATH), { kind: 'doc', url: '/api/plan' });
  assert.deepEqual(apiPath(WORKOUTS_PATH), { kind: 'doc', url: '/api/workouts' });
  assert.deepEqual(apiPath(MINE_PATH), { kind: 'doc', url: '/api/mine' });
  assert.deepEqual(apiPath(NOTES_PATH), { kind: 'doc', url: '/api/notes' });
  assert.deepEqual(apiPath('index.json'), { kind: 'index', url: '/api/rides' });
  assert.deepEqual(apiPath('rides/2026/2026-11-17T1830.json'), { kind: 'ride', url: '/api/rides/2026-11-17T1830' });
  assert.equal(apiPath('garage/x.webp'), null);
  ok('paths: plan, workouts, mine, notes, index, ride files; anything else has no endpoint');
}

// 401: the session ended. The app is told once per call, nothing is retried, the error says to sign in again
{
  const api = fakeApi({ signedIn: false });
  let told = 0;
  const s = client(api, { onSignedOut: () => told++ });
  await assert.rejects(s.getJson(PLAN_PATH), (e) => e.status === 401 && /Sign in again/.test(e.message));
  await assert.rejects(s.pushRide(ride(1)), (e) => e.status === 401);
  await assert.rejects(s.test(), (e) => e.status === 401);
  assert.equal(told, 3, 'onSignedOut once per refused call');
  assert.equal(api.state.calls.filter((c) => c.startsWith('POST')).length, 0, 'the save never went out: limits come first, and they were refused');
  assert.equal(api.state.calls.length, 3, 'no retries');
  ok('401: onSignedOut, status 401, "Sign in again", no retry');
}

// 404 is null (a ride that isn't this rider's, a doc never written), 5xx throws with its status and the server's code
{
  const api = fakeApi();
  const s = client(api);
  assert.equal(await s.getJson('rides/2026/2026-11-01T0900.json'), null);
  assert.equal(await s.getJson(PLAN_PATH), null, 'version 0, doc null: no plan yet');
  assert.deepEqual(await s.getJson('index.json'), { sha: null, json: { version: 1, rides: [] } });
  api.state.fail.push(['GET', /\/api\/plan$/, 502, { error: 'bad_gateway' }]);
  await assert.rejects(s.getJson(PLAN_PATH), (e) => e.status === 502 && /Rodillo 502: bad_gateway/.test(e.message));
  api.state.fail.push(['POST', /save/, 400, { error: 'bad_ride', at: 0, why: 'summary.start must be a date' }]);
  await assert.rejects(s.pushRide(ride(2)), (e) => e.status === 400 && /bad_ride \(summary\.start must be a date\)/.test(e.message));
  await assert.rejects(s.getJson('garage/x.webp'), /No API for/);
  ok('404 is null; 4xx / 5xx throw with the status and the server\'s reason');
}

// me(): the account and the limits the client packs saves with
{
  const api = fakeApi({ limits: { ...LIMITS, batchRides: 4 } });
  const s = client(api);
  assert.deepEqual(s.limits, DEFAULT_LIMITS, 'defaults until /api/me answers');
  const me = await s.test();
  assert.equal(me.user.email, 'rider@example.com');
  assert.equal(s.limits.batchRides, 4);
  ok('me(): account and limits');
}

// docs: version in, version out; a stale write throws 409 with the current doc; 0 creates and never overwrites
{
  const api = fakeApi({ docs: { notes: 'Block 1' } });
  const s = client(api);
  const cur = await s.getJson(NOTES_PATH);
  assert.deepEqual(cur, { sha: 1, json: 'Block 1' });
  assert.deepEqual(await s.putJson(NOTES_PATH, 'Block 1, week 2', 'msg', cur.sha), { version: 2 });
  await assert.rejects(s.putJson(NOTES_PATH, 'stale', 'msg', 1), (e) => e.status === 409 && e.body.version === 2 && e.body.doc === 'Block 1, week 2');
  await assert.rejects(s.putJson(NOTES_PATH, 'again', 'msg'), (e) => e.status === 409, 'no version = create, refused when it exists');
  assert.equal(api.doc('notes'), 'Block 1, week 2');
  assert.deepEqual(await s.putJson(PLAN_PATH, { days: {} }, 'msg'), { version: 1 }, 'no version (GitHub\'s "no sha") creates a missing doc');
  assert.equal(api.state.calls.at(-1), 'POST /api/plan');
  await assert.rejects(s.putJson('index.json', {}, 'm'), /not a document/);
  ok('putJson: version 0 creates, a stale version is 409 with the current doc, nothing overwritten');
}

// updatePlan: the coach writes between the read and the write. The retry runs fn on the doc the 409 returned (no
// second GET) and keeps both edits; it gives up after TRIES; other errors aren't retried; no plan throws.
{
  const api = fakeApi({ docs: { plan: { name: 'Block 1', ftp: 200, settings: {} } } });
  const s = client(api);
  let coach = 0;
  api.state.beforeWrite = (name) => { if (name === 'plan' && coach++ === 0) api.write('plan', { ...api.doc('plan'), days: { '2026-11-30': 'z2-60' } }); };
  const plan = await s.updatePlan((p) => { p.settings.cda = 0.3; }, 'settings');
  assert.equal(plan.settings.cda, 0.3);
  assert.deepEqual(api.doc('plan').days, { '2026-11-30': 'z2-60' }, "the coach's edit is kept");
  assert.equal(api.doc('plan').settings.cda, 0.3, 'and so is ours');
  assert.equal(api.version('plan'), 3);
  assert.equal(gets(api, '/api/plan'), 1, 'one GET: the retry used the doc the 409 returned');

  api.state.beforeWrite = (name) => { if (name === 'plan') api.write('plan', { ...api.doc('plan'), n: (api.doc('plan').n || 0) + 1 }); };
  const before = api.state.calls.length;
  await assert.rejects(s.updatePlan((p) => { p.mine = true; }, 'x'), new RegExp(`after ${TRIES} attempts`));
  assert.equal(api.state.calls.slice(before).filter((c) => c === 'POST /api/plan').length, TRIES);
  assert.equal(api.doc('plan').mine, undefined, 'nothing of ours written');
  api.state.beforeWrite = null;

  api.state.fail.push(['POST', /plan/, 403, { error: 'cross_origin' }]);
  const b2 = api.state.calls.length;
  await assert.rejects(s.updatePlan((p) => { p.x = 1; }, 'x'), (e) => e.status === 403);
  assert.equal(api.state.calls.slice(b2).filter((c) => c.startsWith('POST')).length, 1, '403 is not retried');

  await assert.rejects(client(fakeApi()).updatePlan(() => {}, 'x'), /not found/);
  ok('updatePlan: 409 retried on the returned doc (both edits kept), stops after 3, no retry on 403, no plan throws');
}

// updateJson creates from empty() (version 0); a create that lost to another device's create retries on theirs
{
  const api = fakeApi();
  const s = client(api);
  await s.updateJson(MINE_PATH, (d) => { d.workouts.push('a'); }, 'm', () => ({ version: 1, workouts: [], deleted: {} }));
  assert.deepEqual(api.doc('mine').workouts, ['a']);
  const other = fakeApi();
  const s2 = client(other);
  other.state.beforeWrite = (name) => { if (name === 'mine' && !other.doc('mine')) other.write('mine', { version: 1, workouts: ['phone'], deleted: {} }); };
  await s2.updateJson(MINE_PATH, (d) => { d.workouts.push('mac'); }, 'm', () => ({ version: 1, workouts: [], deleted: {} }));
  assert.deepEqual(other.doc('mine').workouts, ['phone', 'mac'], "the phone's create is kept, ours added on top");
  other.state.fail.push(['POST', /mine/, 409, { error: 'stale', version: 9, doc: { workouts: [] } }], ['POST', /mine/, 409, { error: 'stale', version: 9, doc: { workouts: [] } }], ['POST', /mine/, 409, { error: 'stale', version: 9, doc: { workouts: [] } }]);
  await assert.rejects(s2.updateJson(MINE_PATH, () => {}, 'm'), /after 3 attempts/);
  ok('updateJson: creates with version 0, a lost create retries on the winner, stops after 3');
}

// putJsonFresh: one retry on a stale version
{
  const api = fakeApi({ docs: { workouts: { version: 1, workouts: [] } } });
  const s = client(api);
  api.state.fail.push(['POST', /workouts/, 409, { error: 'stale', version: 1, doc: {} }]);
  await s.putJsonFresh(WORKOUTS_PATH, { version: 1, workouts: ['x'] }, 'm');
  assert.deepEqual(api.doc('workouts').workouts, ['x']);
  api.state.fail.push(['POST', /workouts/, 409, {}], ['POST', /workouts/, 409, {}]);
  await assert.rejects(s.putJsonFresh(WORKOUTS_PATH, {}, 'm'), (e) => e.status === 409);
  ok('putJsonFresh: one retry on a stale version');
}

// packing: in order, a new batch when the next ride passes batchRides or batchBytes, a big ride alone
{
  const L = { batchRides: 3, batchBytes: 1000, rideBytes: 1500 };
  assert.deepEqual(packBatches([300, 300, 300, 300], L), [[0, 1, 2], [3]], 'batchRides');
  assert.deepEqual(packBatches([400, 400, 400], L), [[0, 1], [2]], 'batchBytes, body counted with its brackets and commas');
  assert.deepEqual(packBatches([1200, 100, 100], L), [[0], [1, 2]], 'a ride over batchBytes goes alone');
  assert.deepEqual(packBatches([100, 1200, 100], L), [[0], [1], [2]]);
  assert.deepEqual(packBatches([], L), []);
  // exactly at the limit: {"rides":[a,b]} = 11 + a + b + 1
  assert.deepEqual(packBatches([494, 494], L), [[0, 1]], '1000 characters fit');
  assert.deepEqual(packBatches([494, 495], L), [[0], [1]], '1001 do not');
  assert.equal(tooBig(1500, L), '');
  assert.match(tooBig(1501, L), /too big to save/);
  ok('packBatches: rides and bytes per save, a big ride alone, exact at the limit');
}

// pushRides: an import of 25 one-hour rides goes in saves the server takes, progress after each, one index at the end
{
  const api = fakeApi();
  const s = client(api);
  const docs = Array.from({ length: 25 }, (_, i) => ride(i + 1, 90));
  const seen = [];
  const index = await s.pushRides(docs, 'import', (a, b) => seen.push(`${a}/${b}`));
  const saves = api.state.calls.filter((c) => c.startsWith('POST /api/rides/save')).map((c) => +c.split(' ')[2]);
  assert.ok(saves.every((k) => k <= LIMITS.batchRides) && saves.reduce((a, b) => a + b, 0) === 25, `saves ${saves}`);
  assert.ok(saves.length >= 9 && saves.length <= 13, `about 2 or 3 rides of 90 KB per 256 KB save: ${saves}`);
  assert.equal(seen.length, saves.length);
  assert.equal(seen.at(-1), '25/25');
  assert.equal(index.rides.length, 25);
  assert.equal(api.state.calls[0], 'GET /api/me', 'limits first');
  ok(`pushRides: 25 rides in ${saves.length} saves within the limits, progress after each`);
}

// 413: the server's limits are smaller than the client knew. The answer carries them; the rest is packed again
{
  const api = fakeApi();
  const s = client(api);
  await s.test(); // limits read: 10 rides, 256 KB
  api.state.limits = { ...LIMITS, batchRides: 2, batchBytes: 100 * 1024 };
  const seen = [];
  const index = await s.pushRides(Array.from({ length: 6 }, (_, i) => ride(i + 1, 30)), 'import', (a) => seen.push(a));
  assert.equal(index.rides.length, 6);
  assert.equal(s.limits.batchRides, 2, 'new limits taken from the 413');
  const saves = api.state.calls.filter((c) => c.startsWith('POST /api/rides/save'));
  assert.deepEqual(saves, ['POST /api/rides/save 6', 'POST /api/rides/save 2', 'POST /api/rides/save 2', 'POST /api/rides/save 2']);
  assert.deepEqual(seen, [2, 4, 6]);

  // a 413 mid-import: what was saved stays saved, only the rest is packed again
  const api2 = fakeApi();
  let k = 0;
  const s2 = new ApiSync({ fetchImpl: async (u, init) => {
    if (String(u).endsWith('/save') && k++ === 1) api2.state.limits = { ...LIMITS, batchRides: 1 }; // before the 2nd save
    return api2.fetchImpl(u, init);
  } });
  const seen2 = [];
  const idx = await s2.pushRides(Array.from({ length: 6 }, (_, i) => ride(i + 1, 100)), 'import', (a) => seen2.push(a));
  assert.equal(idx.rides.length, 6);
  assert.deepEqual(api2.state.calls.filter((c) => c.startsWith('POST')),
    ['POST /api/rides/save 2', 'POST /api/rides/save 2', 'POST /api/rides/save 1', 'POST /api/rides/save 1', 'POST /api/rides/save 1', 'POST /api/rides/save 1'],
    'the first save went through; the second hit 413 and the four left went one by one');
  assert.deepEqual(seen2, [2, 3, 4, 5, 6]);

  // limits that keep shrinking: give up after REPACKS
  const api4 = fakeApi();
  const s4 = client(api4);
  await s4.test();
  for (let i = 0; i <= REPACKS; i++) api4.state.fail.push(['POST', /save/, 413, { error: 'too_large', limits: LIMITS }]);
  await assert.rejects(s4.pushRides([ride(1), ride(2)], 'x'), (e) => e.status === 413);
  assert.equal(api4.state.calls.filter((c) => c.startsWith('POST')).length, REPACKS + 1);

  // a ride too big to save at all: refused before anything is sent
  const api5 = fakeApi();
  await assert.rejects(client(api5).pushRides([ride(1, 10), ride(2, 400)], 'x'), (e) => e.status === 413 && /too big to save/.test(e.message));
  assert.equal(api5.state.calls.filter((c) => c.startsWith('POST')).length, 0);
  ok('413: packed again with the limits in the answer, saved rides not re-sent, gives up after 2 repacks, a ride too big refused up front');
}

// pushRide: one save, idempotent by id (the server replaces the ride); deleteRide: gone, a missing id is fine
{
  const api = fakeApi({ rides: [{ id: '2026-11-01T0900', name: 'Old' }] });
  const s = client(api);
  const r = ride(17, 5, 'VO2');
  await s.pushRide(r);
  r.summary.name = 'VO2 (edited)';
  const index = await s.pushRide(r);
  assert.deepEqual(index.rides.map((x) => x.id), ['2026-11-01T0900', '2026-11-17T1800']);
  assert.equal(api.ride('2026-11-17T1800').summary.name, 'VO2 (edited)');
  assert.equal((await s.getJson('rides/2026/2026-11-17T1800.json')).json.summary.name, 'VO2 (edited)');
  assert.deepEqual((await s.deleteRide('2026-11-17T1800')).rides.map((x) => x.id), ['2026-11-01T0900']);
  assert.deepEqual((await s.deleteRide('2026-11-17T1800')).rides.map((x) => x.id), ['2026-11-01T0900'], 'already gone is fine');
  assert.deepEqual((await s.fetchIndex()).map((x) => x.id), ['2026-11-01T0900']);
  api.state.fail.push(['POST', /save/, 500, { error: 'boom' }]);
  await assert.rejects(s.pushRide(r), (e) => e.status === 500);
  ok('pushRide twice stores one ride; deleteRide; fetchIndex; errors surface');
}

// bike photos: a data URL, null when there is none; upload as base64 JSON
{
  const api = fakeApi({ photos: { 'canyon-lux-trail-cf-7': new Uint8Array([82, 73, 70, 70]) } });
  const s = client(api);
  assert.equal(await s.photo('canyon-lux-trail-cf-7'), 'data:image/webp;base64,UklGRg==');
  assert.equal(await s.photo('nope'), null);
  await s.putPhoto('custom', new Uint8Array([1, 2, 3]));
  assert.deepEqual([...api.state.photos.get('custom')], [1, 2, 3]);
  ok('photo(): data URL or null; putPhoto() sends base64');
}

// sign in and out
{
  const api = fakeApi();
  const s = client(api);
  assert.equal(await s.signInUrl('/?signin=done'), '/?signin=done', 'the fake hands back the callback as the Google URL');
  await s.signOut();
  assert.equal(api.state.signedIn, false);
  await s.signOut(); // twice is fine
  api.state.fail.push(['POST', /sign-in/, 500]);
  await assert.rejects(s.signInUrl('/'), /didn't start/);
  ok('signInUrl, signOut (twice is fine)');
}

console.log(`sync errors: ${n} tests passed`);
