'use strict';
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../auth');
const { ah, bad, notFound, forbidden, int, str, oneOf, rateLimit } = require('../util');
const { membership } = require('./messages');

const router = express.Router();
const REASONS = ['spam', 'harassment', 'hate', 'inappropriate', 'cheating', 'impersonation', 'broken', 'other'];

router.post('/', requireAuth, rateLimit({ name: 'report', max: 15, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const targetType = oneOf(req.body.targetType, ['user', 'message', 'room_message', 'game', 'review', 'item'], 'Report type');
  if (!targetType) throw bad('Report type is required.');
  const targetId = int(req.body.targetId, { name: 'Target', min: 1, required: true });
  const reason = oneOf(req.body.reason, REASONS, 'Reason') || 'other';
  const details = str(req.body.details, { name: 'Details', max: 1000 }) || '';
  let targetUserId = null; let snapshot = null;

  if (targetType === 'user') {
    const u = await db.one('SELECT id, username FROM users WHERE id = $1', [targetId]);
    if (!u) throw notFound('Player not found.');
    if (u.id === req.user.id) throw bad('You cannot report yourself.');
    targetUserId = u.id; snapshot = `@${u.username}`;
  } else if (targetType === 'message') {
    const m = await db.one('SELECT * FROM messages WHERE id = $1', [targetId]);
    if (!m) throw notFound('Message not found.');
    await membership(m.conversation_id, req.user.id); // only participants can report a private message
    if (m.sender_id === req.user.id) throw forbidden('You cannot report your own message.');
    targetUserId = m.sender_id; snapshot = m.body;
  } else if (targetType === 'room_message') {
    const m = await db.one('SELECT * FROM room_messages WHERE id = $1', [targetId]);
    if (!m) throw notFound('Message not found.');
    targetUserId = m.user_id; snapshot = m.body;
  } else if (targetType === 'game') {
    const g = await db.one('SELECT id, title FROM games WHERE id = $1', [targetId]);
    if (!g) throw notFound('Game not found.');
    snapshot = g.title;
  } else if (targetType === 'item') {
    const it = await db.one('SELECT id, name, creator_id, image_url FROM avatar_items WHERE id = $1', [targetId]);
    if (!it) throw notFound('Item not found.');
    targetUserId = it.creator_id; snapshot = `[item] ${it.name}${it.image_url ? ' ' + it.image_url : ''}`;
  } else if (targetType === 'review') {
    // targetId = reviewer's user id; details should name the game
    const gameId = int(req.body.gameId, { name: 'Game', min: 1, required: true });
    const r = await db.one('SELECT body, user_id FROM game_reviews WHERE user_id = $1 AND game_id = $2', [targetId, gameId]);
    if (!r) throw notFound('Review not found.');
    targetUserId = r.user_id; snapshot = `[game ${gameId}] ${r.body}`;
  }

  const dup = await db.one(
    "SELECT 1 AS x FROM reports WHERE reporter_id = $1 AND target_type = $2 AND target_id = $3 AND status = 'open'",
    [req.user.id, targetType, targetId]);
  if (dup) return res.json({ ok: true, duplicate: true });

  await db.query(
    `INSERT INTO reports (reporter_id, target_type, target_id, target_user_id, reason, details, snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [req.user.id, targetType, targetId, targetUserId, reason, details, snapshot ? String(snapshot).slice(0, 2000) : null]);
  res.status(201).json({ ok: true });
}));

module.exports = { router, REASONS };
