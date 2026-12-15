'use strict';
/**
 * NEBLOCK wallet, game passes and published animations.
 *   GET  /api/neblock/me                 balance + recent history
 *   GET  /api/games/:id/passes           a game's passes (with "owned" when signed in)
 *   POST /api/games/:id/passes           game owner / staff: make a pass
 *   PATCH/DELETE /api/passes/:id         game owner / staff: change or remove
 *   POST /api/passes/:id/buy             buy with NEBLOCK (the game's creator gets 70%)
 *   POST /api/animations, GET /api/animations/:id   publish / load animations by ID
 *   POST /api/admin/users/:id/neblock    admins: give or take NEBLOCK
 */
const express = require('express');
const db = require('../db');
const { requireAuth, isStaff } = require('../auth');
const isAdmin = (u) => !!u && u.role === 'admin';
const { ah, bad, notFound, forbidden, int, str, rateLimit } = require('../util');
const economy = require('../economy');
const presence = require('../presence');
const { notify } = require('../notify');
const logAdmin = (modId, targetId, action, reason, data) => db.query('INSERT INTO moderation_actions (moderator_id, target_user_id, action, reason, data) VALUES ($1, $2, $3, $4, $5)', [modId, targetId, action, reason || '', data || {}]).catch(() => {});
const tellGift = (userId, amount, note) => notify(userId, { type: 'neblock', title: `You got ${amount.toLocaleString('en-US')} NEBLOCK!`, body: note, link: '/neblock' }).catch(() => {});

const router = express.Router();
const MEDIA = /^\/api\/media\/\d+$/;

router.get('/neblock/me', requireAuth, ah(async (req, res) => {
  const u = await db.one('SELECT neblock FROM users WHERE id = $1', [req.user.id]);
  const tx = await db.many('SELECT amount, kind, note, created_at FROM nb_transactions WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 30', [req.user.id]);
  res.json({ balance: Number(u.neblock), earn: { amount: economy.EARN_AMOUNT, everyMinutes: economy.EARN_EVERY_MS / 60000 }, history: tx.map((t) => ({ amount: Number(t.amount), kind: t.kind, note: t.note, createdAt: t.created_at })) });
}));

// ---------- game passes ----------
const presentPass = (p, owned) => ({ id: p.id, gameId: p.game_id, name: p.name, description: p.description, imageUrl: p.image_url, price: p.price, enabled: p.enabled, sold: p.sold, owned: owned ? owned.has(p.id) : false });
async function gameOf(id) { const g = await db.one('SELECT id, title, created_by FROM games WHERE id = $1', [id]); if (!g) throw notFound('Game not found.'); return g; }
const canManage = (g, user) => user && (g.created_by === user.id || isStaff(user));
async function ownedPasses(userId, gameId) {
  if (!userId) return new Set();
  const rows = await db.many('SELECT o.pass_id FROM gamepass_owners o JOIN gamepasses p ON p.id = o.pass_id WHERE o.user_id = $1 AND ($2::bigint IS NULL OR p.game_id = $2)', [userId, gameId || null]);
  return new Set(rows.map((r) => Number(r.pass_id)));
}
function passFields(body, partial) {
  const f = {};
  if (!partial || body.name !== undefined) f.name = str(body.name, { name: 'Name', min: 1, max: 60 });
  if (!partial || body.description !== undefined) f.description = str(body.description || '', { name: 'Description', max: 500 });
  if (!partial || body.price !== undefined) f.price = int(body.price, { required: true, min: 1, max: 1000000 });
  if (body.imageUrl !== undefined) { const u = body.imageUrl ? String(body.imageUrl) : null; if (u && !MEDIA.test(u)) throw bad('Upload the picture first.'); f.image_url = u; }
  if (partial && body.enabled !== undefined) f.enabled = !!body.enabled;
  return f;
}
router.get('/games/:id/passes', ah(async (req, res) => {
  const g = await gameOf(int(req.params.id, { required: true, min: 1 }));
  const manage = canManage(g, req.user);
  const rows = await db.many(`SELECT * FROM gamepasses WHERE game_id = $1 ${manage ? '' : 'AND enabled'} ORDER BY price, id`, [g.id]);
  const owned = await ownedPasses(req.user && req.user.id, g.id);
  res.json({ passes: rows.map((p) => presentPass(p, owned)), canManage: manage });
}));
router.post('/games/:id/passes', requireAuth, rateLimit({ name: 'pass-create', max: 30, windowMs: 3_600_000 }), ah(async (req, res) => {
  const g = await gameOf(int(req.params.id, { required: true, min: 1 }));
  if (!canManage(g, req.user)) throw forbidden('Only the game’s creator can add game passes.');
  const n = await db.one('SELECT COUNT(*)::int AS n FROM gamepasses WHERE game_id = $1', [g.id]);
  if (n.n >= 50) throw bad('A game can have up to 50 game passes.');
  const f = passFields(req.body, false);
  const p = await db.one('INSERT INTO gamepasses (game_id, name, description, price, image_url) VALUES ($1, $2, $3, $4, $5) RETURNING *', [g.id, f.name, f.description, f.price, f.image_url || null]);
  res.status(201).json({ pass: presentPass(p) });
}));
async function passAndGame(id) { const p = await db.one('SELECT * FROM gamepasses WHERE id = $1', [id]); if (!p) throw notFound('Game pass not found.'); return { p, g: await gameOf(p.game_id) }; }
router.patch('/passes/:id', requireAuth, ah(async (req, res) => {
  const { p, g } = await passAndGame(int(req.params.id, { required: true, min: 1 }));
  if (!canManage(g, req.user)) throw forbidden('Only the game’s creator can change its game passes.');
  const f = passFields(req.body, true); const keys = Object.keys(f); if (!keys.length) throw bad('Nothing to change.');
  const row = await db.one(`UPDATE gamepasses SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`, [p.id, ...keys.map((k) => f[k])]);
  res.json({ pass: presentPass(row) });
}));
router.delete('/passes/:id', requireAuth, ah(async (req, res) => {
  const { p, g } = await passAndGame(int(req.params.id, { required: true, min: 1 }));
  if (!canManage(g, req.user)) throw forbidden('Only the game’s creator can remove its game passes.');
  await db.query('UPDATE gamepasses SET enabled = FALSE WHERE id = $1', [p.id]); // owners keep what they bought
  res.json({ ok: true });
}));
router.post('/passes/:id/buy', requireAuth, rateLimit({ name: 'pass-buy', max: 60, windowMs: 3_600_000 }), ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const out = await db.tx(async (c) => {
    const p = (await c.query('SELECT p.*, g.created_by, g.title AS game_title FROM gamepasses p JOIN games g ON g.id = p.game_id WHERE p.id = $1 FOR UPDATE OF p', [id])).rows[0];
    if (!p || !p.enabled) throw notFound('This game pass is not for sale.');
    if ((await c.query('SELECT 1 FROM gamepass_owners WHERE pass_id = $1 AND user_id = $2', [id, req.user.id])).rows[0]) return { already: true };
    const balance = await economy.charge(c, req.user.id, p.price, { kind: 'pass', note: `Game pass “${p.name}” (${p.game_title})`, sellerId: p.created_by, saleKind: 'pass_sale' });
    await c.query('INSERT INTO gamepass_owners (pass_id, user_id) VALUES ($1, $2)', [id, req.user.id]);
    await c.query('UPDATE gamepasses SET sold = sold + 1 WHERE id = $1', [id]);
    return { already: false, balance };
  });
  const p = await db.one('SELECT * FROM gamepasses WHERE id = $1', [id]);
  res.json({ pass: presentPass(p, new Set([id])), ...out });
}));

// ---------- animations ----------
function cleanAnimation(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.keys)) throw bad('That is not an animation.');
  const text = JSON.stringify(d); if (text.length > 200_000) throw bad('This animation is too big (max 200 KB).');
  if (d.keys.length > 2000) throw bad('Too many keyframes (max 2000).');
  const num = (v, a, b) => { const n = Number(v); return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : 0; };
  const keys = d.keys.filter((k) => k && typeof k === 'object').map((k) => {
    const poses = {};
    for (const [n, v] of Object.entries(k.poses || {}).slice(0, 40)) if (/^[A-Za-z ]{1,20}$/.test(n) && Array.isArray(v)) poses[n] = [0, 1, 2, 3, 4, 5].map((i) => num(v[i], i < 3 ? -720 : -20, i < 3 ? 720 : 20));
    return { t: num(k.t, 0, 60), ease: /^[A-Za-z]{1,12}$/.test(k.ease || '') ? k.ease : 'Sine', poses };
  });
  return { rig: d.rig === 'R6' ? 'R6' : 'R15', length: num(d.length, 0.05, 60) || 1, loop: !!d.loop, priority: ['Core', 'Idle', 'Movement', 'Action'].includes(d.priority) ? d.priority : 'Action', keys };
}
router.post('/animations', requireAuth, rateLimit({ name: 'anim-publish', max: 60, windowMs: 3_600_000 }), ah(async (req, res) => {
  const name = str(req.body.name || 'Animation', { name: 'Name', min: 1, max: 60 });
  const data = cleanAnimation(req.body.data);
  const r = await db.one('INSERT INTO animations (creator_id, name, rig, data) VALUES ($1, $2, $3, $4::jsonb) RETURNING id', [req.user.id, name, data.rig, JSON.stringify(data)]);
  res.status(201).json({ id: Number(r.id), animationId: `nemzz://anim/${r.id}` });
}));
router.get('/animations/:id', ah(async (req, res) => {
  const r = await db.one('SELECT a.id, a.name, a.rig, a.data, a.created_at, u.username FROM animations a LEFT JOIN users u ON u.id = a.creator_id WHERE a.id = $1', [int(req.params.id, { required: true, min: 1 })]);
  if (!r) throw notFound('Animation not found.');
  res.set('Cache-Control', 'public, max-age=300');
  res.json({ id: Number(r.id), name: r.name, rig: r.rig, data: r.data, creator: r.username || null, createdAt: r.created_at });
}));
router.get('/animations', requireAuth, ah(async (req, res) => {
  const rows = await db.many('SELECT id, name, rig, created_at FROM animations WHERE creator_id = $1 ORDER BY id DESC LIMIT 100', [req.user.id]);
  res.json({ animations: rows.map((r) => ({ id: Number(r.id), name: r.name, rig: r.rig, animationId: `nemzz://anim/${r.id}`, createdAt: r.created_at })) });
}));

// ---------- admin ----------
router.post('/admin/users/:id/neblock', requireAuth, ah(async (req, res) => {
  if (!isAdmin(req.user)) throw forbidden('Admins only.');
  const id = int(req.params.id, { required: true, min: 1 }); const amount = int(req.body.amount, { required: true, min: -1000000, max: 1000000 });
  if (!amount) throw bad('Enter an amount.');
  const note = str(req.body.note || (amount > 0 ? 'Gift from the Nemzz team' : 'Adjusted by the Nemzz team'), { max: 200 });
  const bal = await db.tx(async (c) => {
    const u = (await c.query('SELECT neblock FROM users WHERE id = $1 FOR UPDATE', [id])).rows[0]; if (!u) throw notFound('User not found.');
    const next = Math.max(0, Number(u.neblock) + amount);
    await c.query('UPDATE users SET neblock = $2 WHERE id = $1', [id, next]); await economy.addTx(c, id, next - Number(u.neblock), 'admin', note);
    return next;
  });
  economy.pushBalance(id);
  if (amount > 0) tellGift(id, amount, note);
  logAdmin(req.user.id, id, 'neblock_give', note, { amount });
  res.json({ balance: bal });
}));

// Giveaway: give the same amount to every active player, or only to players online right now.
router.post('/admin/neblock/giveaway', requireAuth, rateLimit({ name: 'giveaway', max: 5, windowMs: 60_000 }), ah(async (req, res) => {
  if (!isAdmin(req.user)) throw forbidden('Admins only.');
  const amount = int(req.body.amount, { required: true, min: 1, max: 100000 });
  const who = req.body.who === 'online' ? 'online' : 'all';
  const note = str(req.body.note || 'Giveaway from the Nemzz team', { max: 200 });
  const online = presence.onlineIds();
  if (who === 'online' && !online.length) throw bad('Nobody is online right now.');
  const ids = await db.tx(async (c) => {
    const r = await c.query(`UPDATE users SET neblock = neblock + $1 WHERE status = 'active' AND ($2::int[] IS NULL OR id = ANY($2::int[])) RETURNING id`, [amount, who === 'online' ? online : null]);
    const list = r.rows.map((x) => x.id);
    if (list.length) await c.query(`INSERT INTO nb_transactions (user_id, amount, kind, note) SELECT x, $2, 'admin', $3 FROM UNNEST($1::int[]) AS x`, [list, amount, note]);
    return list;
  });
  logAdmin(req.user.id, null, 'neblock_giveaway', note, { amount, who, players: ids.length });
  res.json({ players: ids.length, amount });
  // Tell everyone after answering (can be many players).
  (async () => { for (const id of ids) { await tellGift(id, amount, note); if (online.includes(id)) economy.pushBalance(id); } })();
}));

module.exports = { router, ownedPasses };
