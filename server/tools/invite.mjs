// Makes one invite as SQL, for the D1 console (Cloudflare > D1 > rodillo > Console) until the admin page exists.
//   node tools/invite.mjs                      any Google account, 14 days
//   node tools/invite.mjs friend@gmail.com     only that Google address
// Prints the code, the /join link and the INSERT to paste. The code is a one-time credential: share it only with
// the person it's for.
import { INVITE_DAYS, newCode, normalizeEmail } from '../src/invites.js';

const email = normalizeEmail(process.argv[2]);
const code = newCode();
const now = Date.now();
const q = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
console.log(`code: ${code}`);
console.log(`link: https://rodillo-api.zrf7ypndrs.workers.dev/join?code=${code}`);
console.log(`\nINSERT INTO invites (code, email, created_by, created_at, expires_at) VALUES (${q(code)}, ${q(email)}, 'console', ${now}, ${now + INVITE_DAYS * 86_400_000});`);
