// Builds the Worker's static assets in server/.site (never committed): the app's files from the repo root, stamped
// by tools/stamp.mjs on this copy (cache busting, the Bluefy freeze), then server/public on top (/join, the admin
// scripts, their font and icons). wrangler.toml's [assets] points at .site; the tests and every deploy build it.
//   node tools/site.mjs [stamp]      stamp: yyyymmddhhmm, default now (UTC). Prints the stamp.
// A file in public/ may only replace an app file with the same bytes (fonts and icons are shared), so /join can
// never shadow part of the app by accident. Paths the Worker answers itself (/api/*, /admin) must not exist here.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const server = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const repo = path.resolve(server, '..');
export const SITE = path.join(server, '.site');

/** What the app loads, as GitHub Pages serves it today (pages.yml deploys the repo minus tooling), minus whoop.html:
 *  WHOOP is paused and that page only works with GitHub and the github.io address (launch session 5). */
export const APP_FILES = ['index.html', 'privacy.html', 'manifest.webmanifest', 'css', 'js', 'fonts', 'icons', 'workouts', 'plans', 'sounds'];
/** public/ files that are build config, not assets. */
const SKIP = new Set(['tsconfig.json']);

/** @param {string} dir @returns {string[]} paths relative to dir */
const walk = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
  .flatMap((d) => (d.isDirectory() ? walk(dir, path.join(rel, d.name)) : [path.join(rel, d.name)]));

/** @param {string} [stamp] */
export function buildSite(stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 12)) {
  if (!/^\d{12}$/.test(stamp)) throw new Error(`stamp must be yyyymmddhhmm, got ${stamp}`);
  fs.rmSync(SITE, { recursive: true, force: true });
  fs.mkdirSync(SITE, { recursive: true });
  for (const f of APP_FILES) {
    const from = path.join(repo, f);
    if (!fs.existsSync(from)) throw new Error(`app file missing: ${f}`);
    fs.cpSync(from, path.join(SITE, f), { recursive: true });
  }
  writeLibrary(SITE);
  const r = spawnSync(process.execPath, [path.join(repo, 'tools', 'stamp.mjs'), stamp], { env: { ...process.env, STAMP_ROOT: SITE }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`stamp failed:\n${r.stdout}${r.stderr}`);
  checkStamp(SITE, stamp);
  const pub = path.join(server, 'public');
  for (const rel of walk(pub)) {
    if (SKIP.has(rel)) continue;
    const dest = path.join(SITE, rel);
    const bytes = fs.readFileSync(path.join(pub, rel));
    if (fs.existsSync(dest) && !bytes.equals(fs.readFileSync(dest))) throw new Error(`public/${rel} would replace a different app file`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes);
  }
  for (const taken of ['api', 'admin', 'admin.html', 'admin/index.html']) {
    if (fs.existsSync(path.join(SITE, taken))) throw new Error(`${taken} is the Worker's own path: no static file may use it`);
  }
  return stamp;
}

/**
 * workouts/library.json: every public workout (workouts/index.json's files) in one file, for the MCP tools (launch
 * session 8, src/tools.js publicLibrary): one static read per isolate instead of one per workout. Public data only.
 * @param {string} dir the site
 */
export function writeLibrary(dir) {
  const wdir = path.join(dir, 'workouts');
  const files = JSON.parse(fs.readFileSync(path.join(wdir, 'index.json'), 'utf8')).workouts;
  const workouts = files.map((f) => JSON.parse(fs.readFileSync(path.join(wdir, f), 'utf8')));
  fs.writeFileSync(path.join(wdir, 'library.json'), JSON.stringify({ version: 1, workouts }));
  return workouts.length;
}

/**
 * The same check pages.yml makes after stamping: one id on the CSS, the entry script and every relative import.
 * @param {string} dir @param {string} stamp
 */
export function checkStamp(dir, stamp) {
  const files = ['index.html', ...walk(path.join(dir, 'js')).map((f) => path.join('js', f))];
  const ids = new Set();
  for (const f of files) {
    const s = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of s.matchAll(/\?v=(\d{12})/g)) ids.add(m[1]);
    if (f.endsWith('.js') && /(from|import\()\s*['"]\.{1,2}\/[^'"?]+\.js['"]/.test(s)) throw new Error(`unstamped import in ${f}`);
    if (f.endsWith('.html') && /(href|src)="(css|js)\/[^"?]+\.(css|js)"/.test(s)) throw new Error(`unstamped link in ${f}`);
  }
  if (ids.size !== 1 || !ids.has(stamp)) throw new Error(`expected one build id ${stamp}, found ${[...ids].join(', ') || 'none'}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(buildSite(process.argv[2]));
}
