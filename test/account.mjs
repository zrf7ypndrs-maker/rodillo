// Export my data and Delete my account (launch session 6): the zip writer (js/zip.js), what the export holds and how
// it's gathered (js/account.js) against test/fake-api.mjs, the typed confirmation, and the API client's two new calls
// (`updateText` for the coach notes, `deleteAccount`). server/test/worker.mjs runs the same client calls on the Worker.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { zip, crc32, dosTime, deflateRaw } from '../js/zip.js';
import { typedMatches, exportName, exportReadme, rideEntries, collectExport, exportZip, deleteError, sizeText, DELETE_WORD, connectionLine } from '../js/account.js';
import { ApiSync, NOTES_PATH, PLAN_PATH } from '../js/api-sync.js';
import { buildRide } from '../js/stats.js';
import { fakeApi } from './fake-api.mjs';

const require = createRequire(import.meta.url);
const { Decoder, Stream } = require('@garmin/fitsdk');

let n = 0;
const ok = (name) => { n++; console.log('ok -', name); };

/** Reads a zip back (central directory, then each local entry): name -> bytes, checking every CRC. */
function unzip(buf) {
  const b = Buffer.from(buf);
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'end of central directory');
  const count = b.readUInt16LE(end + 10), cd = b.readUInt32LE(end + 16);
  const out = new Map();
  let p = cd;
  for (let i = 0; i < count; i++) {
    assert.equal(b.readUInt32LE(p), 0x02014b50);
    const method = b.readUInt16LE(p + 10), crc = b.readUInt32LE(p + 16), csize = b.readUInt32LE(p + 20), size = b.readUInt32LE(p + 24);
    const nlen = b.readUInt16LE(p + 28), xlen = b.readUInt16LE(p + 30), clen = b.readUInt16LE(p + 32), off = b.readUInt32LE(p + 42);
    const name = b.subarray(p + 46, p + 46 + nlen).toString('utf8');
    assert.equal(b.readUInt32LE(off), 0x04034b50, `${name}: local header`);
    const start = off + 30 + b.readUInt16LE(off + 26) + b.readUInt16LE(off + 28);
    const stored = b.subarray(start, start + csize);
    const data = method === 8 ? zlib.inflateRawSync(stored) : Buffer.from(stored);
    assert.equal(data.length, size, `${name}: size`);
    assert.equal(crc32(data), crc, `${name}: crc`);
    out.set(name, data);
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

// ------------------------------------------------------------------ zip
{
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926, 'the CRC-32 check value');
  assert.equal(crc32(new Uint8Array()), 0);
  assert.deepEqual(dosTime(new Date(2026, 10, 30, 14, 7, 31)), { time: (14 << 11) | (7 << 5) | 15, date: (46 << 9) | (11 << 5) | 30 });
  const big = 'x'.repeat(20_000);
  const files = zip([
    { name: 'a/hello.txt', data: 'héllo' },
    { name: 'a/b/bytes.bin', data: new Uint8Array([0, 1, 2, 255]) },
    { name: 'a/big.txt', data: big, deflated: zlib.deflateRawSync(Buffer.from(big)) },
    { name: 'a/tiny.txt', data: 'ab', deflated: zlib.deflateRawSync(Buffer.from('ab')) }, // deflate bigger: stored
    { name: 'a/empty.txt', data: '' },
  ], new Date(2026, 10, 30, 12));
  const back = unzip(files);
  assert.deepEqual([...back.keys()], ['a/hello.txt', 'a/b/bytes.bin', 'a/big.txt', 'a/tiny.txt', 'a/empty.txt']);
  assert.equal(back.get('a/hello.txt').toString('utf8'), 'héllo');
  assert.deepEqual([...back.get('a/b/bytes.bin')], [0, 1, 2, 255]);
  assert.equal(back.get('a/big.txt').toString(), big);
  assert.ok(files.length < 5000, `deflated: ${files.length} bytes`);
  assert.equal(back.get('a/empty.txt').length, 0);
  assert.throws(() => zip([{ name: 'x', data: '' }, { name: 'x', data: '' }]), /repeated/);
  assert.throws(() => zip([{ name: '../x', data: '' }]), /bad/);
  assert.throws(() => zip([{ name: '/x', data: '' }]), /bad/);
  // the system's unzip agrees, where there is one (CI's ubuntu has it)
  const tmp = path.join(os.tmpdir(), `rodillo-zip-${process.pid}.zip`);
  fs.writeFileSync(tmp, files);
  const t = spawnSync('unzip', ['-t', tmp], { encoding: 'utf8' });
  if (!t.error) assert.match(t.stdout, /No errors detected/, t.stdout + t.stderr);
  fs.rmSync(tmp);
  // CompressionStream's raw deflate is what zip expects
  const d = await deflateRaw(big);
  assert.ok(d && d.length < 200);
  assert.equal(zlib.inflateRawSync(d).toString(), big);
}
ok('zip: stored and deflated entries, UTF-8 names, CRC-32, DOS time; unzip -t agrees');

// ------------------------------------------------------------------ typed confirmation and refusals
{
  assert.ok(typedMatches('DELETE', DELETE_WORD));
  assert.ok(typedMatches(' delete ', DELETE_WORD), 'any case, spaces trimmed (phones capitalize)');
  assert.ok(!typedMatches('DELET', DELETE_WORD));
  assert.ok(!typedMatches('DELETE ME', DELETE_WORD));
  assert.ok(!typedMatches('', DELETE_WORD));
  assert.ok(!typedMatches(null, DELETE_WORD));
  assert.ok(!typedMatches('', ''), 'no word: never');
  assert.ok(typedMatches('Rider@Example.com ', 'rider@example.com'), 'an email, for the admin');
  assert.match(deleteError({ status: 403, body: { error: 'admin_account' } }), /admin account/);
  assert.match(deleteError({ status: 401, body: { error: 'signed_out' } }), /Sign in again/);
  assert.match(deleteError({ status: 400, body: { error: 'confirm' } }), /Type DELETE/);
  assert.match(deleteError({ status: 500 }), /try again/);
  // the export's size: an account with no rides is a few KB, not "0.0 MB" (Agustín's live check)
  assert.equal(sizeText(0), '1 KB');
  assert.equal(sizeText(3300), '3 KB');
  assert.equal(sizeText(1048575), '1024 KB');
  assert.equal(sizeText(1048576), '1.0 MB');
  assert.equal(sizeText(3.44 * 1048576), '3.4 MB');
}
ok('typedMatches, deleteError and sizeText');

// ------------------------------------------------------------------ the export
/** A recorded ride (power, HR, cadence, speed), the way the app saves it. */
function rideDoc(day, minutes = 20) {
  const start = Date.parse(`2026-11-${String(day).padStart(2, '0')}T12:00:00Z`);
  const samples = Array.from({ length: minutes * 60 }, (_, i) => ({ t: start + i * 1000, power: 150 + (i % 60), hr: 120 + (i % 20), cadence: 88, speed: 8, distance: 8 * i, grade: 0, target: 160, gear: 0, si: 0, st: i, wt: i }));
  return buildRide(samples, { name: `Ride ${day}`, ftp: 200, startMs: start, segs: null });
}
{
  const r1 = rideDoc(10), r2 = rideDoc(12);
  const hrOnly = { summary: { id: '2026-11-14T0800', name: 'Imported', start: '2026-11-14T08:00:00Z', tss: 30, tssFrom: 'hr' }, intervals: [], streams: {} };
  const plan = { name: 'Get fitter, 4 weeks', ftp: 210, days: { '2026-12-01': 'z2-60' }, settings: { riderName: 'Ana' } };
  const api = fakeApi({ docs: { plan, notes: '# Training program\n', mine: { version: 1, workouts: [{ id: 'mine-a', name: 'A', steps: [] }], deleted: {} } }, rides: [r1, r2, hrOnly] });
  const s = new ApiSync({ fetchImpl: api.fetchImpl });
  const seen = [];
  const entries = await collectExport(s, { settings: { ftp: 210, riderName: 'Ana' }, today: '2026-11-30', email: 'ana@example.com', onProgress: (a, b) => seen.push(`${a}/${b}`) });
  assert.deepEqual(seen, ['0/3', '1/3', '2/3', '3/3']);
  assert.ok(api.state.calls.every((c) => c.startsWith('GET ')), 'reads only');
  const folder = exportName('2026-11-30');
  assert.equal(folder, 'rodillo-export-2026-11-30');
  const names = entries.map((e) => e.name);
  for (const f of ['README.txt', 'plan.json', 'settings.json', 'coach-notes.md', 'coach-workouts.json', 'my-workouts.json', 'rides.json']) assert.ok(names.includes(`${folder}/${f}`), f);
  for (const r of [r1, r2, hrOnly]) assert.ok(names.includes(`${folder}/rides/${r.summary.id}.json`), r.summary.id);
  assert.ok(names.includes(`${folder}/fit/${r1.summary.id}.fit`) && names.includes(`${folder}/fit/${r2.summary.id}.fit`));
  assert.ok(!names.includes(`${folder}/fit/${hrOnly.summary.id}.fit`), 'no recorded data, no FIT');
  const files = unzip(await exportZip(entries, new Date(2026, 10, 30)));
  assert.equal(files.size, entries.length);
  assert.deepEqual(JSON.parse(files.get(`${folder}/plan.json`)), plan);
  assert.equal(files.get(`${folder}/coach-notes.md`).toString(), '# Training program\n');
  assert.equal(JSON.parse(files.get(`${folder}/my-workouts.json`)).workouts[0].id, 'mine-a');
  assert.deepEqual(JSON.parse(files.get(`${folder}/coach-workouts.json`)), { version: 1, workouts: [] }, 'none yet: an empty list');
  assert.equal(JSON.parse(files.get(`${folder}/rides.json`)).rides.length, 3);
  assert.deepEqual(JSON.parse(files.get(`${folder}/rides/${r1.summary.id}.json`)), r1);
  assert.match(files.get(`${folder}/README.txt`).toString(), /for ana@example.com, 2026-11-30[\s\S]*3 files[\s\S]*2 files/);
  // the FIT file is a real activity with the ride's power
  const fit = files.get(`${folder}/fit/${r1.summary.id}.fit`);
  const dec = new Decoder(Stream.fromByteArray([...fit]));
  assert.ok(dec.isFIT() && dec.checkIntegrity(), 'FIT integrity');
  const { messages } = dec.read();
  assert.equal(messages.recordMesgs.length, 20 * 60);
  assert.equal(messages.recordMesgs[30].power, r1.streams.power[30]);
  // an account with nothing in it still exports (empty files, no rides)
  const none = await collectExport(new ApiSync({ fetchImpl: fakeApi().fetchImpl }), { settings: {}, today: '2026-11-30' });
  assert.equal(none.length, 7);
  assert.match(String(none[0].data), /0 files/);
  assert.match(exportReadme({ rides: 1, fits: 1 }), /1 file\b/);
  assert.deepEqual(rideEntries({ summary: { id: '../x' }, streams: {} }, 'f').map((e) => e.name), ['f/rides/.._x.json'], 'an odd id stays inside its folder');
}
ok('export: plan, settings, notes, workouts, the ride list, every ride file and its FIT, read with GETs only');

// ------------------------------------------------------------------ the API client: coach notes as text, account delete
{
  const api = fakeApi({ docs: { plan: { days: {} } } });
  const s = new ApiSync({ fetchImpl: api.fetchImpl });
  assert.equal(await s.updateText(NOTES_PATH, (t) => `${t}# Notes\n`), '# Notes\n', 'no notes yet: starts from empty text');
  assert.equal(api.doc('notes'), '# Notes\n');
  // the coach writes in between: the 409's text is used, both lines stay
  api.state.beforeWrite = (name) => { if (name === 'notes' && api.version('notes') === 1) api.write('notes', '# Notes\n- coach line\n'); };
  assert.equal(await s.updateText(NOTES_PATH, (t) => `${t}- block line\n`), '# Notes\n- coach line\n- block line\n');
  api.state.beforeWrite = () => api.write('notes', `x${api.version('notes')}`);
  await assert.rejects(s.updateText(NOTES_PATH, (t) => t), /after 3 attempts/);
  api.state.beforeWrite = null;
  api.state.fail.push(['POST', /\/api\/notes/, 500]);
  await assert.rejects(s.updateText(NOTES_PATH, (t) => t), (e) => e.status === 500);

  await assert.rejects(new ApiSync({ fetchImpl: fakeApi({ role: 'admin' }).fetchImpl }).deleteAccount(), (e) => e.status === 403 && deleteError(e).includes('admin'));
  assert.deepEqual(await s.deleteAccount(), { ok: true });
  assert.equal(api.state.deleted, true);
  await assert.rejects(s.getJson(PLAN_PATH), (e) => e.status === 401, 'signed out after');
}
ok('ApiSync.updateText (409 retried on the returned text) and deleteAccount (admin refused)');

// ------------------------------------------------------------------ connected AI apps (launch session 8)
{
  const now = new Date('2026-12-01T15:00:00').getTime();
  const day = (s) => new Date(s).getTime();
  assert.deepEqual(connectionLine({ id: 'g1', name: 'Claude', connectedAt: day('2026-11-28T10:00:00'), usedAt: day('2026-12-01T09:00:00') }, now), { name: 'Claude', sub: 'Connected Nov 28 · used today' });
  assert.equal(connectionLine({ id: 'g2', name: 'ChatGPT', connectedAt: day('2026-11-30T10:00:00'), usedAt: day('2026-11-30T22:00:00') }, now).sub, 'Connected Nov 30 · used yesterday');
  assert.equal(connectionLine({ id: 'g3', name: 'Gemini', connectedAt: now, usedAt: null }, now).sub, 'Connected Dec 1 · not used yet');
  assert.equal(connectionLine({ id: 'g4', name: '', connectedAt: day('2025-12-24T10:00:00'), usedAt: day('2026-11-20T10:00:00') }, now).sub, 'Connected Dec 24, 2025 · used Nov 20');
  assert.equal(connectionLine({ id: 'g4', name: '', connectedAt: now, usedAt: null }, now).name, 'An AI app');
  // the API client against the fake (server/test/worker.mjs runs the same calls against the Worker)
  const api = fakeApi({ connections: [{ id: 'rdg_a', name: 'Claude', connectedAt: now, usedAt: null }] });
  const s = new ApiSync({ fetchImpl: api.fetchImpl });
  assert.deepEqual((await s.connections()).map((c) => c.name), ['Claude']);
  assert.deepEqual(await s.disconnectApp('rdg_a'), { ok: true });
  assert.deepEqual(await s.connections(), []);
  assert.equal(await s.disconnectApp('rdg_a'), null, 'already gone: a 404, which the client reads as nothing there');
}
ok('connectionLine and ApiSync.connections / disconnectApp: the AI apps list in Settings > Account');

console.log(`\n${n} account tests passed`);
