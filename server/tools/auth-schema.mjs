// Prints the SQL Better Auth wants for Rodillo's auth options, from Better Auth itself (node:sqlite, in memory).
//   node tools/auth-schema.mjs            the CREATE statements for an empty database (how 0001_auth.sql was made)
//   node tools/auth-schema.mjs --check    exits 1 if the migrations in migrations/ leave anything for Better Auth to add
// Run --check after upgrading better-auth or changing authOptions(); test/auth.mjs runs it too.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getMigrations } from 'better-auth/db/migration';
import { authOptions } from '../src/auth.js';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'migrations');

/** Every migration file, in order, as one SQL string. */
export function migrationsSql() {
  return fs.readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
}

/** @param {DatabaseSync} database */
async function pending(database) {
  const env = /** @type {any} */ ({ DB: database, BETTER_AUTH_URL: 'http://localhost', BETTER_AUTH_SECRET: 'x'.repeat(32), GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x' });
  const { toBeCreated, toBeAdded, compileMigrations } = await getMigrations(/** @type {any} */ (authOptions(env)));
  return { toBeCreated, toBeAdded, sql: await compileMigrations() };
}

/** What Better Auth would still create or add on top of our migrations (empty = in step). */
export async function schemaDrift() {
  const database = new DatabaseSync(':memory:');
  database.exec(migrationsSql());
  const { toBeCreated, toBeAdded } = await pending(database);
  return [...toBeCreated.map((t) => `create table ${t.table}`), ...toBeAdded.flatMap((t) => Object.keys(t.fields).map((f) => `add ${t.table}.${f}`))];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes('--check')) {
    const drift = await schemaDrift();
    console.log(drift.length ? `auth schema: migrations are missing ${drift.join(', ')}` : 'auth schema: migrations match Better Auth');
    process.exit(drift.length ? 1 : 0);
  }
  console.log((await pending(new DatabaseSync(':memory:'))).sql);
}
