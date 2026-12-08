'use strict';
const express = require('express');
const db = require('../db');
const chatState = require('../chat-state');
const { requireAuth, requireStaff, isStaff } = require('../auth');
const { ah, bad, notFound, forbidden, int, str, hit, HttpError } = require('../util');
const { publicUser, USER_COLS } = require('../social');
const { cleanMessage } = require('../moderation');
const { getIo, notify } = require('../notify');

const router = express.Router();

const RULES = [
  'Be respectful. No harassment, hate speech, threats or bullying.',
  'No spam, flooding, scams or unsolicited advertising.',
  'Keep it safe: never share passwords or personal information (addresses, phone numbers).',
  'No sexual, violent or otherwise inappropriate content.',
  'Use the Report button instead of arguing. Moderators review every report.',
  'Moderators may delete messages, mute or suspend accounts that break these rules.',
];

const presentRoomMessage = (m, slug) => ({
  id: m.id,
  room: slug,
  body: m.deleted_at ? null : m.body,
  deleted: !!m.deleted_at,
  createdAt: m.created_at,
  user: publicUser(m),
});

async function loadRoom(slug) {
  const room = await db.one(`
    SELECT r.*, g.slug AS game_slug, g.title AS game_title, g.thumbnail_url AS game_thumb, g.enabled AS game_enabled
      FROM chat_rooms r LEFT JOIN games g ON g.id = r.game_id
     WHERE r.slug = $1`, [String(slug || '').slice(0, 40)]);
  if (!room || !room.is_public || (room.game_id && !room.game_enabled)) throw notFound('Chat room not found.');
  return room;
}

const presentRoom = (r) => ({
  slug: r.slug,
  name: r.name,
  description: r.description,
  locked: r.locked,
  game: r.game_id ? { slug: r.game_slug, title: r.game_title, thumbnailUrl: r.game_thumb } : null,
  online: chatState.count(r.slug),
});

router.get('/rules', (_req, res) => res.json({ rules: RULES }));

router.get('/rooms', ah(async (_req, res) => {
  const rows = await db.many(`
    SELECT r.*, g.slug AS game_slug, g.title AS game_title, g.thumbnail_url AS game_thumb, g.enabled AS game_enabled,
           (SELECT MAX(created_at) FROM room_messages m WHERE m.room_id = r.id) AS last_activity
      FROM chat_rooms r LEFT JOIN games g ON g.id = r.game_id
     WHERE r.is_public AND (r.game_id IS NULL OR g.enabled)
     ORDER BY (r.game_id IS NULL) DESC, last_activity DESC NULLS LAST, r.id`);
  res.json({ rooms: rows.map((r) => ({ ...presentRoom(r), lastActivity: r.last_activity })), rules: RULES });
}));

router.get('/rooms/:slug', ah(async (req, res) => {
  const room = await loadRoom(req.params.slug);
  let mutedUntil = null;
  if (req.user) {
    const m = await db.one('SELECT muted_until FROM room_members WHERE room_id = $1 AND user_id = $2', [room.id, req.user.id]);
    const roomMute = m && m.muted_until && new Date(m.muted_until) > new Date() ? m.muted_until : null;
    const globalMute = req.user.chat_muted_until && new Date(req.user.chat_muted_until) > new Date() ? req.user.chat_muted_until : null;
    mutedUntil = roomMute || globalMute;
  }
  res.json({ room: { ...presentRoom(room), mutedUntil }, rules: RULES });
}));

router.get('/rooms/:slug/messages', ah(async (req, res) => {
  const room = await loadRoom(req.params.slug);
  const before = int(req.query.before, { min: 1 }) || null;
  const me = req.user ? req.user.id : null;
  const rows = await db.many(`
    SELECT m.id, m.body, m.created_at, m.deleted_at, ${USER_COLS()}
      FROM room_messages m
      LEFT JOIN users u ON u.id = m.user_id
      LEFT JOIN profiles p ON p.user_id = u.id
     WHERE m.room_id = $1 AND ($2::bigint IS NULL OR m.id < $2)
       AND ($3::bigint IS NULL OR NOT EXISTS (SELECT 1 FROM blocked_users b WHERE b.blocker_id = $3 AND b.blocked_id = m.user_id))
     ORDER BY m.id DESC LIMIT 51`, [room.id, before, me]);
  res.json({ messages: rows.slice(0, 50).reverse().map((m) => presentRoomMessage(m, room.slug)), hasMore: rows.length > 50 });
}));

router.post('/rooms/:slug/messages', requireAuth, ah(async (req, res) => {
  const me = req.user;
  if (!hit(`room-msg:${me.id}`, 5, 10_000)) throw new HttpError(429, 'Slow down — you can send 5 messages every 10 seconds.', 'rate_limited');
  const room = await loadRoom(req.params.slug);
  if (room.locked && !isStaff(me)) throw forbidden('This room is locked by moderators.');
  if (me.chat_muted_until && new Date(me.chat_muted_until) > new Date()) {
    throw forbidden(`You are muted from community chat until ${new Date(me.chat_muted_until).toUTCString()}.`);
  }
  const rm = await db.one('SELECT muted_until FROM room_members WHERE room_id = $1 AND user_id = $2', [room.id, me.id]);
  if (rm && rm.muted_until && new Date(rm.muted_until) > new Date()) {
    throw forbidden(`You are muted in this room until ${new Date(rm.muted_until).toUTCString()}.`);
  }
  const body = cleanMessage(req.body.body, { userId: me.id, max: 1000, scope: 'public' });
  const msg = await db.one('INSERT INTO room_messages (room_id, user_id, body) VALUES ($1, $2, $3) RETURNING *', [room.id, me.id, body]);
  await db.query(`
    INSERT INTO room_members (room_id, user_id) VALUES ($1, $2)
    ON CONFLICT (room_id, user_id) DO UPDATE SET last_seen_at = NOW()`, [room.id, me.id]);
  const out = presentRoomMessage({
    ...msg, id: msg.id, username: me.username, display_name: me.display_name, avatar_url: me.avatar_url,
    avatar_preset: me.avatar_preset, role: me.role,
  }, room.slug);
  out.user = { id: me.id, username: me.username, displayName: me.display_name || me.username, avatarUrl: me.avatar_url, avatarPreset: me.avatar_preset, role: me.role };
  const io = getIo();
  if (io) io.to('chat:' + room.slug).emit('room:message', out);
  res.status(201).json({ message: out });
}));

router.delete('/messages/:id', requireAuth, ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const m = await db.one('SELECT m.*, r.slug FROM room_messages m JOIN chat_rooms r ON r.id = m.room_id WHERE m.id = $1', [id]);
  if (!m) throw notFound('Message not found.');
  const staff = isStaff(req.user);
  if (m.user_id !== req.user.id && !staff) throw forbidden();
  await db.query('UPDATE room_messages SET deleted_at = NOW(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL', [id, req.user.id]);
  if (staff && m.user_id !== req.user.id) {
    await db.query(
      `INSERT INTO moderation_actions (moderator_id, target_user_id, action, reason, data) VALUES ($1, $2, 'delete_message', $3, $4)`,
      [req.user.id, m.user_id, str(req.body?.reason, { max: 500 }) || '', { roomMessageId: id, body: m.body }]);
  }
  const io = getIo();
  if (io) io.to('chat:' + m.slug).emit('room:message_deleted', { id, room: m.slug });
  res.json({ ok: true });
}));

// ---------- moderators: mute a user in one room ----------
router.post('/rooms/:slug/mute', requireStaff, ah(async (req, res) => {
  const room = await loadRoom(req.params.slug);
  const userId = int(req.body.userId, { name: 'User', min: 1, required: true });
  const minutes = int(req.body.minutes, { name: 'Minutes', min: 0, max: 60 * 24 * 30, required: true });
  const reason = str(req.body.reason, { name: 'Reason', max: 500 }) || '';
  const target = await db.one('SELECT id, role FROM users WHERE id = $1', [userId]);
  if (!target) throw notFound('Player not found.');
  if (target.role === 'admin' || (target.role === 'moderator' && req.user.role !== 'admin')) throw forbidden('You cannot mute this account.');
  const until = minutes === 0 ? null : new Date(Date.now() + minutes * 60_000);
  await db.query(`
    INSERT INTO room_members (room_id, user_id, muted_until) VALUES ($1, $2, $3)
    ON CONFLICT (room_id, user_id) DO UPDATE SET muted_until = EXCLUDED.muted_until`, [room.id, userId, until]);
  await db.query(
    `INSERT INTO moderation_actions (moderator_id, target_user_id, action, reason, data) VALUES ($1, $2, $3, $4, $5)`,
    [req.user.id, userId, minutes === 0 ? 'room_unmute' : 'room_mute', reason, { room: room.slug, minutes }]);
  await notify(userId, {
    type: 'moderation',
    title: minutes === 0 ? `You were unmuted in #${room.name}` : `You were muted in #${room.name} for ${minutes} minutes`,
    body: reason, link: `/community/${room.slug}`,
  });
  res.json({ ok: true, mutedUntil: until });
}));

module.exports = { router, RULES };
