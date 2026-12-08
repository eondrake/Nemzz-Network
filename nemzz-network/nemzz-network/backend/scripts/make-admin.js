'use strict';
/**
 * Promote an existing account to administrator.
 * Usage:  npm run make-admin -- <username-or-email>
 * (Run it on your computer with DATABASE_URL set to Render's *External* Database URL, or in the Render Shell.)
 */
require('dotenv').config();
const { Client } = require('pg');

async function main() {
  const who = process.argv[2];
  if (!who) {
    console.error('Usage: npm run make-admin -- <username-or-email>');
    process.exit(1);
  }
  const url = process.env.DATABASE_URL;
  const ssl = process.env.DATABASE_SSL ? process.env.DATABASE_SSL === 'true' : /\.render\.com/.test(url || '');
  const client = new Client({ connectionString: url, ssl: ssl ? { rejectUnauthorized: false } : false });
  await client.connect();
  const r = await client.query(
    "UPDATE users SET role = 'admin' WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1) RETURNING id, username, email",
    [who]);
  await client.end();
  if (!r.rowCount) {
    console.error(`No account found for "${who}". Register on the website first.`);
    process.exit(1);
  }
  console.log(`✔ ${r.rows[0].username} (${r.rows[0].email}) is now an administrator.`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
