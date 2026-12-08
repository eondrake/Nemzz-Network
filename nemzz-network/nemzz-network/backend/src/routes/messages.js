'use strict';
const express = require('express');
const db = require('../db');
const presence = require('../presence');
const { requireAuth } = require('../auth');
const { ah, bad, notFound, forbidden, int, rateLimit, hit, HttpError } = require('../util');
const { publicUser, USER_COLS, assertCanMessage } = require('../social');
const { cleanMessage } = require('../moderation');
const { notify, emitToUsers, emitToUser } = require('../notify');

const router = express.Router();
router.use(requireAuth);

const presentMessage = (m) => ({
  id: m.id,
  conversationId: m.conversation_id,
  senderId: m.sender_id,
  body: m.deleted_at ? null : m.body,
  deleted: !!m.deleted_at,
  createdAt: m.created_at,
});

/** Returns { conversation, otherId } or throws 404 if the user is not a member. */
async function membership(conversationId, userId) {
  const r = await db.one(`
    SELECT c.id, me.last_read_message_id,
           (SELECT user_id FROM conversation_members WHERE conversation_id = c.id AND user_id <> $2 LIMIT 1) AS other_id
      FROM conversations c
      JOIN conversation_members me ON me.conversation_id = c.id AND me.user_id = $2
     WHERE c.id = $1`, [conversationId, userId]);
  if (!r) throw notFound('Conversation not found.');
  return r;
}

async function canMessageFlag(me, other) {
  try { await assertCanMessage(me, other); return { canMessage: true, reason: null }; } catch (e) { return { canMessage: false, reason: e.message }; }
}

// ---------- list ----------
router.get('/', ah(async (req, res) => {
  const me = req.user.id;
  const rows = await db.many(`
    SELECT c.id AS conversation_id, c.last_message_at, mine.last_read_message_id,
           ${USER_COLS()},
           om.last_read_message_id AS other_last_read,
           lm.id AS last_id, lm.body AS last_body, lm.sender_id AS last_sender, lm.created_at AS last_at, lm.deleted_at AS last_deleted,
           (SELECT COUNT(*) FROM messages m
             WHERE m.conversation_id = c.id AND m.id > mine.last_read_message_id AND m.sender_id <> $1 AND m.deleted_at IS NULL) AS unread,
           EXISTS (SELECT 1 FROM blocked_users b WHERE (b.blocker_id = $1 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $1)) AS blocked
      FROM conversation_members mine
      JOIN conversations c ON c.id = mine.conversation_id
      JOIN conversation_members om ON om.conversation_id = c.id AND om.user_id <> $1
      JOIN users u ON u.id = om.user_id
      JOIN profiles p ON p.user_id = u.id
      LEFT JOIN LATERAL (
        SELECT id, body, sender_id, created_at, deleted_at FROM messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1
      ) lm ON TRUE
     WHERE mine.user_id = $1 AND lm.id IS NOT NULL
     ORDER BY c.last_message_at DESC LIMIT 100`, [me]);
  res.json({
    conversations: rows.map((r) => ({
      id: r.conversation_id,
      user: { ...publicUser(r), ...presence.visibleStatus(r.id) },
      lastMessage: { id: r.last_id, senderId: r.last_sender, body: r.last_deleted ? null : r.last_body, deleted: !!r.last_deleted, createdAt: r.last_at },
      unread: r.unread,
      otherLastRead: r.other_last_read,
      blocked: r.blocked,
    })),
  });
}));

router.get('/unread-count', ah(async (req, res) => {
  const r = await db.one(`
    SELECT COUNT(*) AS n FROM messages m
      JOIN conversation_members mine ON mine.conversation_id = m.conversation_id AND mine.user_id = $1
     WHERE m.id > mine.last_read_message_id AND m.sender_id <> $1 AND m.deleted_at IS NULL`, [req.user.id]);
  res.json({ unread: r.n });
}));

// ---------- open or create a 1:1 conversation ----------
router.post('/', rateLimit({ name: 'conv-open', max: 60, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const me = req.user.id;
  const other = int(req.body.userId, { name: 'User', min: 1, required: true });
  if (other === me) throw bad('You cannot message yourself.');
  const key = `${Math.min(me, other)}:${Math.max(me, other)}`;
  let conv = await db.one('SELECT id FROM conversations WHERE direct_key = $1', [key]);
  if (!conv) {
    await assertCanMessage(me, other);
    conv = await db.tx(async (c) => {
      await c.query('INSERT INTO conversations (direct_key) VALUES ($1) ON CONFLICT (direct_key) DO NOTHING', [key]);
      const row = (await c.query('SELECT id FROM conversations WHERE direct_key = $1', [key])).rows[0];
      await c.query(
        'INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING', [row.id, me, other]);
      return row;
    });
  }
  res.json({ conversationId: conv.id });
}));

// ---------- conversation detail + history ----------
router.get('/:id', ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const m = await membership(id, req.user.id);
  const u = await db.one(`SELECT ${USER_COLS()} FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`, [m.other_id]);
  const other = await db.one('SELECT last_read_message_id FROM conversation_members WHERE conversation_id = $1 AND user_id = $2', [id, m.other_id]);
  res.json({
    conversation: {
      id,
      user: u ? { ...publicUser(u), ...presence.visibleStatus(u.id) } : null,
      otherLastRead: other ? other.last_read_message_id : 0,
      ...(await canMessageFlag(req.user.id, m.other_id)),
    },
  });
}));

router.get('/:id/messages', ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  await membership(id, req.user.id);
  const before = int(req.query.before, { min: 1 }) || null;
  const rows = await db.many(`
    SELECT * FROM messages WHERE conversation_id = $1 AND ($2::bigint IS NULL OR id < $2)
     ORDER BY id DESC LIMIT 41`, [id, before]);
  res.json({ messages: rows.slice(0, 40).reverse().map(presentMessage), hasMore: rows.length > 40 });
}));

// ---------- send ----------
router.post('/:id/messages', ah(async (req, res) => {
  const me = req.user.id;
  if (!hit(`dm:${me}`, 10, 10_000)) throw new HttpError(429, 'You are sending messages too quickly.', 'rate_limited');
  const id = int(req.params.id, { required: true, min: 1 });
  const m = await membership(id, me);
  if (!m.other_id) throw forbidden('This conversation is closed.');
  await assertCanMessage(me, m.other_id);
  const body = cleanMessage(req.body.body, { userId: me, max: 2000, scope: 'private' });
  const msg = await db.tx(async (c) => {
    const row = (await c.query(
      'INSERT INTO messages (conversation_id, sender_id, body) VALUES ($1, $2, $3) RETURNING *', [id, me, body])).rows[0];
    await c.query('UPDATE conversations SET last_message_at = NOW() WHERE id = $1', [id]);
    await c.query('UPDATE conversation_members SET last_read_message_id = $1 WHERE conversation_id = $2 AND user_id = $3', [row.id, id, me]);
    return row;
  });
  const out = { ...presentMessage(msg), clientId: typeof req.body.clientId === 'string' ? req.body.clientId.slice(0, 40) : undefined };
  const sender = { id: me, username: req.user.username, displayName: req.user.display_name || req.user.username, avatarUrl: req.user.avatar_url, avatarPreset: req.user.avatar_preset };
  emitToUsers([me, m.other_id], 'dm:new', { message: out, sender });

  // One unread "new message" notification per conversation at a time (avoids flooding the list).
  const existing = await db.one(
    `SELECT 1 AS x FROM notifications WHERE user_id = $1 AND type = 'message' AND read_at IS NULL AND data->>'conversationId' = $2`,
    [m.other_id, String(id)]);
  if (!existing) {
    await notify(m.other_id, {
      type: 'message', title: `New message from ${req.user.username}`, body: body.slice(0, 120),
      link: `/messages/${id}`, actorId: me, data: { conversationId: String(id) },
    });
  }
  res.status(201).json({ message: out });
}));

// ---------- read receipts ----------
router.post('/:id/read', ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const m = await membership(id, req.user.id);
  const messageId = int(req.body.messageId, { min: 1, required: true });
  const r = await db.one(`
    UPDATE conversation_members SET last_read_message_id = GREATEST(last_read_message_id, $1)
     WHERE conversation_id = $2 AND user_id = $3
       AND $1 <= (SELECT COALESCE(MAX(id), 0) FROM messages WHERE conversation_id = $2)
     RETURNING last_read_message_id`, [messageId, id, req.user.id]);
  if (r) {
    emitToUser(m.other_id, 'dm:read', { conversationId: id, userId: req.user.id, lastReadMessageId: r.last_read_message_id });
    emitToUser(req.user.id, 'dm:read-self', { conversationId: id, lastReadMessageId: r.last_read_message_id });
    await db.query(
      `UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND type = 'message' AND read_at IS NULL AND data->>'conversationId' = $2`,
      [req.user.id, String(id)]);
  }
  res.json({ ok: true });
}));

// ---------- delete my message ----------
router.delete('/messages/:messageId', ah(async (req, res) => {
  const mid = int(req.params.messageId, { required: true, min: 1 });
  const msg = await db.one('SELECT * FROM messages WHERE id = $1', [mid]);
  if (!msg) throw notFound('Message not found.');
  if (msg.sender_id !== req.user.id) throw forbidden('You can only delete your own messages.');
  await db.query('UPDATE messages SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL', [mid]);
  const members = await db.many('SELECT user_id FROM conversation_members WHERE conversation_id = $1', [msg.conversation_id]);
  emitToUsers(members.map((x) => x.user_id), 'dm:deleted', { conversationId: msg.conversation_id, messageId: mid });
  res.json({ ok: true });
}));

module.exports = { router, membership };
