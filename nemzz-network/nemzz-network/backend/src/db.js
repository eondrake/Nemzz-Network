'use strict';
const { Pool, types } = require('pg');
const config = require('./config');

// Return BIGINT / COUNT(*) values as JavaScript numbers instead of strings (ids stay far below 2^53).
types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)));

const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: config.databaseSsl ? { rejectUnauthorized: false } : false,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => console.error('[db] idle client error', err.message));

/** Run a parameterised query. Always use $1, $2… placeholders — never string-concatenate user input. */
async function query(text, params = []) {
  return pool.query(text, params);
}

async function one(text, params) {
  const r = await pool.query(text, params);
  return r.rows[0] || null;
}

async function many(text, params) {
  const r = await pool.query(text, params);
  return r.rows;
}

/** Run fn(client) inside a transaction. */
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    const after = client.afterCommit; client.afterCommit = null;
    if (after) for (const f of after) { try { f(); } catch (_) { /* ignore */ } }
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw err;
  } finally {
    client.afterCommit = null;
    client.release();
  }
}

module.exports = { pool, query, one, many, tx };
