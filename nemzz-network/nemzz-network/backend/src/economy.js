'use strict';
/**
 * NEBLOCK economy helpers: paying, earning while online, and the transaction history.
 * Every balance change happens inside a database transaction with the buyer's row locked,
 * so two purchases at the same moment can never spend the same NEBLOCK twice.
 */
const db = require('./db');
const presence = require('./presence');
const { emitToUser } = require('./notify');
const { bad } = require('./util');

const EARN_AMOUNT = 5;                 // NEBLOCK
const EARN_EVERY_MS = 5 * 60 * 1000;   // every 5 minutes online
const CREATOR_SHARE = 0.7;             // creators get 70% of each sale (like Roblox's marketplace fee)

async function addTx(c, userId, amount, kind, note) {
  await c.query('INSERT INTO nb_transactions (user_id, amount, kind, note) VALUES ($1, $2, $3, $4)', [userId, amount, kind, String(note || '').slice(0, 200)]);
}
/** Inside a transaction: take `price` from the buyer and give the seller their share. Returns the buyer's new balance. */
async function charge(c, buyerId, price, { kind, note, sellerId, saleKind }) {
  if (!price) return null;
  const b = (await c.query('SELECT neblock FROM users WHERE id = $1 FOR UPDATE', [buyerId])).rows[0];
  if (!b || Number(b.neblock) < price) throw bad(`You need ${price} NEBLOCK but have ${b ? b.neblock : 0}. You earn 5 NEBLOCK every 5 minutes you are online.`);
  const left = (await c.query('UPDATE users SET neblock = neblock - $2 WHERE id = $1 RETURNING neblock', [buyerId, price])).rows[0].neblock;
  await addTx(c, buyerId, -price, kind, note);
  if (sellerId && sellerId !== buyerId) {
    const share = Math.floor(price * CREATOR_SHARE);
    if (share > 0) { await c.query('UPDATE users SET neblock = neblock + $2 WHERE id = $1', [sellerId, share]); await addTx(c, sellerId, share, saleKind, note); }
    c.afterCommit = c.afterCommit || []; c.afterCommit.push(() => pushBalance(sellerId));
  }
  return Number(left);
}
async function pushBalance(userId) {
  try { const r = await db.one('SELECT neblock FROM users WHERE id = $1', [userId]); if (r) emitToUser(userId, 'nb:balance', { balance: Number(r.neblock) }); } catch (_) {}
}
// ---- earning: 5 NEBLOCK for every 5 minutes someone stays online ----
const onlineSince = new Map(); // userId -> time of last payout (or when they came online)
async function earnTick() {
  const now = Date.now(); const due = [];
  for (const id of presence.onlineIds()) {
    const t = onlineSince.get(id);
    if (t === undefined) onlineSince.set(id, now);
    else if (now - t >= EARN_EVERY_MS) { due.push(id); onlineSince.set(id, now); }
  }
  for (const id of [...onlineSince.keys()]) if (!presence.isOnline(id)) onlineSince.delete(id);
  if (!due.length) return;
  try {
    const rows = await db.tx(async (c) => {
      const r = (await c.query("UPDATE users SET neblock = neblock + $2 WHERE id = ANY($1::bigint[]) AND status = 'active' RETURNING id, neblock", [due, EARN_AMOUNT])).rows;
      for (const x of r) await addTx(c, x.id, EARN_AMOUNT, 'online', 'Online reward');
      return r;
    });
    for (const x of rows) emitToUser(x.id, 'nb:balance', { balance: Number(x.neblock), gained: EARN_AMOUNT });
  } catch (err) { console.error('[neblock] earn failed', err.message); }
}
let timer = null;
function startEarning() { if (!timer) { timer = setInterval(earnTick, 30_000); if (timer.unref) timer.unref(); } }

module.exports = { charge, addTx, pushBalance, startEarning, earnTick, EARN_AMOUNT, EARN_EVERY_MS, CREATOR_SHARE, _onlineSince: onlineSince };
