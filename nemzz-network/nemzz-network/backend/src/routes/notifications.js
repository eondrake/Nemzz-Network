'use strict';
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../auth');
const { ah, int } = require('../util');
const { presentNotification } = require('../notify');

const router = express.Router();
router.use(requireAuth);

router.get('/', ah(async (req, res) => {
  const before = int(req.query.before, { min: 1 }) || null;
  const unreadOnly = req.query.unread === '1';
  const rows = await db.many(`
    SELECT n.*, u.username AS actor_username, p.display_name AS actor_display_name,
           p.avatar_url AS actor_avatar_url, p.avatar_preset AS actor_avatar_preset
      FROM notifications n
      LEFT JOIN users u ON u.id = n.actor_id
      LEFT JOIN profiles p ON p.user_id = u.id
     WHERE n.user_id = $1 AND ($2::bigint IS NULL OR n.id < $2) AND ($3::boolean = FALSE OR n.read_at IS NULL)
     ORDER BY n.id DESC LIMIT 31`, [req.user.id, before, unreadOnly]);
  res.json({ notifications: rows.slice(0, 30).map((n) => presentNotification(n)), hasMore: rows.length > 30 });
}));

router.get('/unread-count', ah(async (req, res) => {
  const r = await db.one('SELECT COUNT(*) AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL', [req.user.id]);
  res.json({ unread: r.n });
}));

router.post('/read-all', ah(async (req, res) => {
  await db.query('UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL', [req.user.id]);
  res.json({ ok: true });
}));

router.post('/:id/read', ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  await db.query('UPDATE notifications SET read_at = COALESCE(read_at, NOW()) WHERE id = $1 AND user_id = $2', [id, req.user.id]);
  res.json({ ok: true });
}));

router.delete('/:id', ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  await db.query('DELETE FROM notifications WHERE id = $1 AND user_id = $2', [id, req.user.id]);
  res.json({ ok: true });
}));

module.exports = router;
