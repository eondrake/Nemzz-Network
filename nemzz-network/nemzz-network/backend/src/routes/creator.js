'use strict';
/** Player game publishing: any logged-in player can publish and manage their own games. */
const express = require('express');
const db = require('../db');
const config = require('../config');
const { requireAuth, isStaff } = require('../auth');
const { ah, bad, notFound, forbidden, int, str, rateLimit } = require('../util');
const { GAME_SELECT, presentGame, gameFields } = require('../games-util');
const { notify } = require('../notify');
const { ensureGameChatRoom } = require('./games');

const router = express.Router();
router.use(requireAuth);

async function loadOwn(req) {
  const id = int(req.params.id, { required: true, min: 1 });
  const g = await db.one('SELECT * FROM games WHERE id = $1', [id]);
  if (!g) throw notFound('Game not found.');
  if (g.created_by !== req.user.id && req.user.role !== 'admin') throw forbidden('You can only manage games you published.');
  return g;
}

async function tellAdmins(title, body, link) {
  const admins = await db.many("SELECT id FROM users WHERE role = 'admin' AND status = 'active'");
  for (const a of admins) await notify(a.id, { type: 'moderation', title, body, link }).catch(() => {});
}

router.get('/games', ah(async (req, res) => {
  const rows = await db.many(`${GAME_SELECT} WHERE g.created_by = $1 ORDER BY g.created_at DESC`, [req.user.id]);
  res.json({ games: rows.map((g) => presentGame(g, { full: true })), autoApprove: config.autoApproveGames });
}));

router.post('/games', rateLimit({ name: 'publish', max: 10, windowMs: 24 * 3_600_000 }), ah(async (req, res) => {
  if (req.body.confirmRights !== true) throw bad('Please confirm you own this game or have permission to publish it.');
  const f = gameFields(req.body || {}, false);
  const live = config.autoApproveGames || isStaff(req.user);
  Object.assign(f, {
    created_by: req.user.id, enabled: live, review_status: live ? 'approved' : 'pending', submitted_at: new Date(),
  });
  const cols = Object.keys(f);
  let row;
  try {
    row = await db.one(
      `INSERT INTO games (${cols.join(', ')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING *`, Object.values(f));
  } catch (err) {
    if (err.code === '23505') throw bad('A game with that URL name (slug) already exists. Choose a different title or slug.');
    if (err.code === '23503') throw bad('That category does not exist.');
    throw err;
  }
  if (row.enabled) await ensureGameChatRoom(row);
  else await tellAdmins(`New game waiting for review: ${row.title}`, `Submitted by @${req.user.username}`, '/admin/games');
  const full = await db.one(`${GAME_SELECT} WHERE g.id = $1`, [row.id]);
  res.status(201).json({ game: presentGame(full, { full: true }), live });
}));

router.patch('/games/:id', rateLimit({ name: 'publish-edit', max: 60, windowMs: 3_600_000 }), ah(async (req, res) => {
  const g = await loadOwn(req);
  const f = gameFields(req.body || {}, true);
  if (!Object.keys(f).length) throw bad('Nothing to update.');
  // Changing where the game is hosted needs a fresh review (unless reviews are off).
  const needsReview = !config.autoApproveGames && !isStaff(req.user) && f.game_url && f.game_url !== g.game_url;
  if (needsReview) Object.assign(f, { enabled: false, review_status: 'pending', review_note: '', submitted_at: new Date() });
  if (g.review_status === 'rejected' && !config.autoApproveGames && !isStaff(req.user)) {
    Object.assign(f, { enabled: false, review_status: 'pending', review_note: '', submitted_at: new Date() }); // resubmit
  }
  const cols = Object.keys(f); const vals = Object.values(f); vals.push(g.id);
  let row;
  try {
    row = await db.one(`UPDATE games SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = NOW() WHERE id = $${vals.length} RETURNING *`, vals);
  } catch (err) {
    if (err.code === '23505') throw bad('A game with that URL name (slug) already exists.');
    if (err.code === '23503') throw bad('That category does not exist.');
    if (err.code === '23514') throw bad('Invalid value (check max players and the https game URL).');
    throw err;
  }
  if (row.review_status === 'pending' && g.review_status !== 'pending') {
    await tellAdmins(`Game waiting for review: ${row.title}`, `Updated by @${req.user.username}`, '/admin/games');
  }
  if (!row.supports_multiplayer || row.max_players < 2 || !row.enabled) {
    await db.query("UPDATE game_rooms SET status = 'closed', closed_at = NOW() WHERE game_id = $1 AND status <> 'closed'", [g.id]);
  }
  const full = await db.one(`${GAME_SELECT} WHERE g.id = $1`, [g.id]);
  res.json({ game: presentGame(full, { full: true }), sentForReview: row.review_status === 'pending' });
}));

router.delete('/games/:id', ah(async (req, res) => {
  const g = await loadOwn(req);
  await db.query('DELETE FROM games WHERE id = $1', [g.id]);
  res.json({ ok: true });
}));

router.post('/games/:id/updates', rateLimit({ name: 'publish-upd', max: 20, windowMs: 24 * 3_600_000 }), ah(async (req, res) => {
  const g = await loadOwn(req);
  const title = str(req.body.title, { name: 'Update title', required: true, max: 120 });
  const body = str(req.body.body, { name: 'Update notes', max: 5000 }) || '';
  const u = await db.one('INSERT INTO game_updates (game_id, title, body) VALUES ($1, $2, $3) RETURNING *', [g.id, title, body]);
  await db.query('UPDATE games SET updated_at = NOW() WHERE id = $1', [g.id]);
  res.status(201).json({ update: { id: u.id, title: u.title, body: u.body, createdAt: u.created_at } });
}));

module.exports = router;
