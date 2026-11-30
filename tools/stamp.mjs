// Cache-busting stamp. Only the deploy runs it (.github/workflows/pages.yml), on its own copy: the code in the repo
// has no ?v= (npm test fails if it does), so editors and the type checker read the imports as they are.
//
// GitHub Pages lets browsers cache files for ~10 minutes, and Bluefy (iPhone) can
// end up with a fresh index.html but a stale app.js, which freezes the ride screen.
// This puts one build id on the CSS, the entry script and every relative JS import,
// so a new index.html always pulls the matching code.
import fs from 'node:fs';
import path from 'node:path';

// STAMP_ROOT: stamp a copy somewhere else (server/tools/site.mjs stamps the app it copies into the Worker's assets).
const root = path.resolve(process.env.STAMP_ROOT || path.join(path.dirname(new URL(import.meta.url).pathname), '..'));
const stamp = process.argv[2] || new Date().toISOString().replace(/\D/g, '').slice(0, 12); // yyyymmddhhmm UTC

const bust = (spec) => `${spec.replace(/\?v=[^'"]*$/, '')}?v=${stamp}`;
let changed = 0;
const rewrite = (file, fn) => {
  const p = path.join(root, file);
  if (!fs.existsSync(p)) return; // the Worker's copy has no whoop.html (server/tools/site.mjs)
  const before = fs.readFileSync(p, 'utf8');
  const after = fn(before);
  if (after !== before) { fs.writeFileSync(p, after); changed++; }
};

for (const html of ['index.html', 'whoop.html']) {
  rewrite(html, (s) => s
    .replace(/(href|src)="((?:css|js)\/[^"?]+\.(?:css|js))(\?v=[^"]*)?"/g, (_, attr, file) => `${attr}="${bust(file)}"`));
}

const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true })
  .flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith('.js') ? [path.join(dir, d.name)] : []));
for (const file of walk('js')) {
  rewrite(file, (s) => s.replace(/(\bfrom\s*|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"]+?\.js)(\?v=[^'"]*)?\2/g,
    (_, kw, q, spec) => `${kw}${q}${bust(spec)}${q}`));
}
console.log(`build ${stamp}: ${changed} file(s) updated`);
