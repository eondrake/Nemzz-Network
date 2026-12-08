'use strict';
/**
 * Applies every .sql file in /migrations (in name order) exactly once.
 * Runs automatically before the server starts (`npm start`).
 */
const fs = require('fs');
const path = require('path');
require('dotenv').config();
const { Client } = require('pg');

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('[migrate] DATABASE_URL is not set.');
    process.exit(1);
  }
  const ssl = process.env.DATABASE_SSL ? process.env.DATABASE_SSL === 'true' : /\.render\.com/.test(url);
  const client = new Client({ connectionString: url, ssl: ssl ? { rejectUnauthorized: false } : false });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock(424242)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const dir = path.join(__dirname, '..', 'migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      console.log(`[migrate] applying ${file}…`);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`${file} failed: ${err.message}`);
      }
    }
    console.log('[migrate] database is up to date.');
  } finally {
    await client.query('SELECT pg_advisory_unlock(424242)').catch(() => {});
    await client.end();
  }
}

main().catch((err) => {
  console.error('[migrate] ERROR', err.message);
  process.exit(1);
});
