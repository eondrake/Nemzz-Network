'use strict';
const express = require('express');
const db = require('../db');
const presence = require('../presence');
const { requireStaff, requireAdmin } = require('../auth');
const { ah, bad, notFound, forbidden, int, str, bool, oneOf, slugify } = require('../util');
const { publicUser, USER_COLS } = require('../social');
const { GAME_SELECT, presentGame, gameFields: sharedGameFields } = require('../games-util');
const gameFields = (b, partial) => sharedGameFields(b, partial, { adminFields: true });
const { notify, getIo } = require('../notify');
const config = require('../config');
const { emailEnabled, sendAnnouncement } = require('../email');
const { ensureGameChatRoom } = require('./games');

const router = express.Router();
router.use(requireStaff); // every admin route needs at least moderator; admin-only routes add requireAdmin

const logAction = (modId, targetId, action, reason = '', data = {}) => db.query(
  'INSERT INTO moderation_actions (moderator_id, target_user_id, action, reason, data) VALUES ($1, $2, $3, $4, $5)',
  [modId, targetId, action, reason, data]);

// ================= DASHBOARD =================
router.get('/stats', ah(async (_req, res) => {
  const s = await db.one(`
    SELECT
      (SELECT COUNT(*) FROM users) AS total_users,
      (SELECT COUNT(*) FROM users WHERE status = 'suspended') AS suspended_users,
      (SELECT COUNT(*) FROM users WHERE created_at > NOW() - INTERVAL '7 days') AS new_users_7d,
      (SELECT COUNT(DISTINCT user_id) FROM sessions WHERE last_used_at > NOW() - INTERVAL '24 hours') AS active_users_24h,
      (SELECT COUNT(*) FROM games) AS total_games,
      (SELECT COUNT(*) FROM games WHERE enabled) AS enabled_games,
      (SELECT COALESCE(SUM(play_count), 0) FROM games) AS total_plays,
      (SELECT COUNT(*) FROM recently_played WHERE last_played_at > NOW() - INTERVAL '7 days') AS players_7d,
      (SELECT COUNT(*) FROM reports WHERE status = 'open') AS open_reports,
      (SELECT COUNT(*) FROM games WHERE review_status = 'pending') AS pending_games,
      (SELECT COUNT(*) FROM room_messages WHERE created_at > NOW() - INTERVAL '24 hours') AS community_messages_24h,
      (SELECT COUNT(*) FROM messages WHERE created_at > NOW() - INTERVAL '24 hours') AS private_messages_24h,
      (SELECT COUNT(*) FROM game_rooms WHERE status <> 'closed') AS open_game_rooms`);
  const topGames = await db.many(`${GAME_SELECT} ORDER BY g.play_count DESC LIMIT 10`);
  res.json({
    stats: { ...s, online_now: presence.onlineCount() },
    topGames: topGames.map((g) => presentGame(g)),
  });
}));

// ================= GAMES (admin only) =================
router.get('/games', requireAdmin, ah(async (_req, res) => {
  const rows = await db.many(`${GAME_SELECT} ORDER BY (g.review_status = 'pending') DESC, g.created_at DESC`);
  res.json({ games: rows.map((g) => presentGame(g, { full: true })) });
}));

router.post('/games', requireAdmin, ah(async (req, res) => {
  const f = gameFields(req.body || {}, false);
  f.created_by = req.user.id;
  const cols = Object.keys(f);
  const vals = Object.values(f);
  let row;
  try {
    row = await db.one(
      `INSERT INTO games (${cols.join(', ')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING *`, vals);
  } catch (err) {
    if (err.code === '23505') throw bad('A game with that slug already exists.');
    if (err.code === '23503') throw bad('That category does not exist.');
    throw err;
  }
  if (row.enabled) await ensureGameChatRoom(row);
  await logAction(req.user.id, null, 'game_create', '', { gameId: row.id, title: row.title });
  const full = await db.one(`${GAME_SELECT} WHERE g.id = $1`, [row.id]);
  res.status(201).json({ game: presentGame(full, { full: true }) });
}));

router.patch('/games/:id', requireAdmin, ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const f = gameFields(req.body || {}, true);
  if (!Object.keys(f).length) throw bad('Nothing to update.');
  if (f.enabled === true) { f.review_status = 'approved'; f.review_note = ''; } // enabling a game approves it
  const cols = Object.keys(f);
  const vals = Object.values(f);
  vals.push(id);
  let row;
  try {
    row = await db.one(
      `UPDATE games SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = NOW() WHERE id = $${vals.length} RETURNING *`, vals);
  } catch (err) {
    if (err.code === '23505') throw bad('A game with that slug already exists.');
    if (err.code === '23503') throw bad('That category does not exist.');
    if (err.code === '23514') throw bad('Invalid value (check max players and the https game URL).');
    throw err;
  }
  if (!row) throw notFound('Game not found.');
  if (row.enabled) await ensureGameChatRoom(row);
  if (row.max_players < 2 || !row.supports_multiplayer || !row.enabled) {
    // close rooms that can no longer run
    await db.query("UPDATE game_rooms SET status = 'closed', closed_at = NOW() WHERE game_id = $1 AND status <> 'closed'", [id]);
  }
  await logAction(req.user.id, null, 'game_update', '', { gameId: id, fields: cols });
  const full = await db.one(`${GAME_SELECT} WHERE g.id = $1`, [id]);
  res.json({ game: presentGame(full, { full: true }) });
}));

// Approve or reject a game a player submitted.
router.post('/games/:id/review', requireAdmin, ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const action = oneOf(req.body.action, ['approve', 'reject'], 'Action');
  if (!action) throw bad('Choose approve or reject.');
  const note = str(req.body.note, { name: 'Note', max: 500 }) || '';
  const g = await db.one(
    `UPDATE games SET review_status = $1, review_note = $2, enabled = $3, updated_at = NOW() WHERE id = $4 RETURNING *`,
    [action === 'approve' ? 'approved' : 'rejected', note, action === 'approve', id]);
  if (!g) throw notFound('Game not found.');
  if (action === 'approve') await ensureGameChatRoom(g);
  await logAction(req.user.id, g.created_by, action === 'approve' ? 'game_approve' : 'game_reject', note, { gameId: id, title: g.title });
  if (g.created_by && g.created_by !== req.user.id) {
    await notify(g.created_by, {
      type: 'moderation',
      title: action === 'approve' ? `Your game "${g.title}" is now live!` : `Your game "${g.title}" was not approved`,
      body: note, link: action === 'approve' ? `/game/${g.slug}` : '/creator',
    });
  }
  res.json({ ok: true });
}));

router.delete('/games/:id', requireAdmin, ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const g = await db.one('DELETE FROM games WHERE id = $1 RETURNING id, title', [id]);
  if (!g) throw notFound('Game not found.');
  await logAction(req.user.id, null, 'game_delete', '', { gameId: id, title: g.title });
  res.json({ ok: true });
}));

router.post('/games/:id/updates', requireAdmin, ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const title = str(req.body.title, { name: 'Update title', required: true, max: 120 });
  const body = str(req.body.body, { name: 'Update notes', max: 5000 }) || '';
  const g = await db.one('SELECT id FROM games WHERE id = $1', [id]);
  if (!g) throw notFound('Game not found.');
  const u = await db.one('INSERT INTO game_updates (game_id, title, body) VALUES ($1, $2, $3) RETURNING *', [id, title, body]);
  await db.query('UPDATE games SET updated_at = NOW() WHERE id = $1', [id]);
  res.status(201).json({ update: { id: u.id, title: u.title, body: u.body, createdAt: u.created_at } });
}));

router.delete('/game-updates/:id', requireAdmin, ah(async (req, res) => {
  await db.query('DELETE FROM game_updates WHERE id = $1', [int(req.params.id, { required: true, min: 1 })]);
  res.json({ ok: true });
}));

// ================= CATEGORIES (admin only) =================
router.post('/categories', requireAdmin, ah(async (req, res) => {
  const name = str(req.body.name, { name: 'Name', required: true, max: 60 });
  const slug = slugify(req.body.slug || name).slice(0, 40);
  if (!slug) throw bad('Invalid category name.');
  const icon = str(req.body.icon, { name: 'Icon', max: 40 }) || 'gamepad-2';
  const sort = int(req.body.sortOrder, { min: 0, max: 1000 }) ?? 100;
  try {
    const c = await db.one('INSERT INTO categories (slug, name, icon, sort_order) VALUES ($1, $2, $3, $4) RETURNING *', [slug, name, icon, sort]);
    res.status(201).json({ category: c });
  } catch (err) {
    if (err.code === '23505') throw bad('That category already exists.');
    throw err;
  }
}));

router.patch('/categories/:id', requireAdmin, ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const name = str(req.body.name, { name: 'Name', max: 60 });
  const icon = str(req.body.icon, { name: 'Icon', max: 40 });
  const sort = int(req.body.sortOrder, { min: 0, max: 1000 });
  const c = await db.one(`UPDATE categories SET name = COALESCE($1, name), icon = COALESCE($2, icon), sort_order = COALESCE($3, sort_order)
                           WHERE id = $4 RETURNING *`, [name, icon, sort, id]);
  if (!c) throw notFound('Category not found.');
  res.json({ category: c });
}));

router.delete('/categories/:id', requireAdmin, ah(async (req, res) => {
  await db.query('DELETE FROM categories WHERE id = $1', [int(req.params.id, { required: true, min: 1 })]);
  res.json({ ok: true });
}));

// ================= USERS =================
router.get('/users', ah(async (req, res) => {
  const q = str(req.query.q, { max: 60 }) || '';
  const status = oneOf(req.query.status || null, ['active', 'suspended'], 'Status');
  const role = oneOf(req.query.role || null, ['user', 'moderator', 'admin'], 'Role');
  const rows = await db.many(`
    SELECT ${USER_COLS()}, u.email, u.neblock, u.status, u.suspended_reason, u.email_verified, u.created_at, u.chat_muted_until,
           (SELECT MAX(last_used_at) FROM sessions s WHERE s.user_id = u.id) AS last_active,
           (SELECT COUNT(*) FROM reports r WHERE r.target_user_id = u.id) AS report_count
      FROM users u JOIN profiles p ON p.user_id = u.id
     WHERE ($1 = '' OR LOWER(u.username) LIKE $2 OR LOWER(u.email) LIKE $2 OR LOWER(p.display_name) LIKE $2)
       AND ($3::text IS NULL OR u.status = $3) AND ($4::text IS NULL OR u.role = $4)
     ORDER BY u.created_at DESC LIMIT 100`,
  [q, '%' + q.toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c) + '%', status, role]);
  res.json({
    users: rows.map((r) => ({
      ...publicUser(r), email: r.email, status: r.status, suspendedReason: r.suspended_reason, emailVerified: r.email_verified,
      createdAt: r.created_at, lastActive: r.last_active, reportCount: r.report_count, chatMutedUntil: r.chat_muted_until,
      online: presence.isOnline(r.id), neblock: Number(r.neblock || 0),
    })),
  });
}));

async function loadTarget(req) {
  const id = int(req.params.id, { required: true, min: 1 });
  const t = await db.one('SELECT id, username, role, status FROM users WHERE id = $1', [id]);
  if (!t) throw notFound('User not found.');
  if (t.id === req.user.id) throw forbidden('You cannot moderate your own account.');
  if (t.role === 'admin' && req.user.role !== 'admin') throw forbidden('Moderators cannot act on administrators.');
  if (t.role === 'moderator' && req.user.role !== 'admin') throw forbidden('Only administrators can act on moderators.');
  return t;
}

router.post('/users/:id/suspend', ah(async (req, res) => {
  const t = await loadTarget(req);
  const reason = str(req.body.reason, { name: 'Reason', max: 500 }) || 'Violation of community rules';
  await db.query("UPDATE users SET status = 'suspended', suspended_reason = $1 WHERE id = $2", [reason, t.id]);
  await db.query('DELETE FROM sessions WHERE user_id = $1', [t.id]);
  const io = getIo();
  if (io) {
    io.to('user:' + t.id).emit('account:suspended', { reason });
    io.in('user:' + t.id).disconnectSockets(true);
  }
  await logAction(req.user.id, t.id, 'suspend', reason);
  res.json({ ok: true });
}));

router.post('/users/:id/restore', ah(async (req, res) => {
  const t = await loadTarget(req);
  await db.query("UPDATE users SET status = 'active', suspended_reason = NULL WHERE id = $1", [t.id]);
  await logAction(req.user.id, t.id, 'restore', str(req.body.reason, { max: 500 }) || '');
  await notify(t.id, { type: 'moderation', title: 'Your account has been restored', body: 'Welcome back. Please follow the community rules.' });
  res.json({ ok: true });
}));

router.post('/users/:id/mute', ah(async (req, res) => {
  const t = await loadTarget(req);
  const minutes = int(req.body.minutes, { name: 'Minutes', min: 0, max: 60 * 24 * 30, required: true });
  const reason = str(req.body.reason, { name: 'Reason', max: 500 }) || '';
  const until = minutes === 0 ? null : new Date(Date.now() + minutes * 60_000);
  await db.query('UPDATE users SET chat_muted_until = $1 WHERE id = $2', [until, t.id]);
  await logAction(req.user.id, t.id, minutes === 0 ? 'unmute' : 'mute', reason, { minutes });
  await notify(t.id, {
    type: 'moderation',
    title: minutes === 0 ? 'Your community chat mute was lifted' : `You are muted from community chat for ${minutes} minutes`,
    body: reason,
  });
  res.json({ ok: true, mutedUntil: until });
}));

router.post('/users/:id/role', requireAdmin, ah(async (req, res) => {
  const t = await loadTarget(req);
  const role = oneOf(req.body.role, ['user', 'moderator', 'admin'], 'Role');
  if (!role) throw bad('Role is required.');
  await db.query('UPDATE users SET role = $1 WHERE id = $2', [role, t.id]);
  await logAction(req.user.id, t.id, 'set_role', '', { role });
  await notify(t.id, { type: 'moderation', title: `Your role is now: ${role}` });
  res.json({ ok: true });
}));

// ================= REPORTS =================
router.get('/reports', ah(async (req, res) => {
  const status = oneOf(req.query.status || 'open', ['open', 'resolved', 'dismissed'], 'Status');
  const rows = await db.many(`
    SELECT r.*, ru.username AS reporter_username, tu.username AS target_username, tu.status AS target_status,
           mu.username AS resolver_username
      FROM reports r
      LEFT JOIN users ru ON ru.id = r.reporter_id
      LEFT JOIN users tu ON tu.id = r.target_user_id
      LEFT JOIN users mu ON mu.id = r.resolved_by
     WHERE r.status = $1 ORDER BY r.created_at DESC LIMIT 100`, [status]);
  res.json({
    reports: rows.map((r) => ({
      id: r.id, targetType: r.target_type, targetId: r.target_id, reason: r.reason, details: r.details,
      snapshot: r.snapshot, status: r.status, createdAt: r.created_at, resolvedAt: r.resolved_at,
      reporter: r.reporter_username, resolver: r.resolver_username,
      targetUser: r.target_user_id ? { id: r.target_user_id, username: r.target_username, status: r.target_status } : null,
    })),
  });
}));

router.post('/reports/:id/resolve', ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const action = oneOf(req.body.action, ['resolve', 'dismiss'], 'Action') || 'resolve';
  const removeContent = !!bool(req.body.removeContent);
  const r = await db.one('SELECT * FROM reports WHERE id = $1', [id]);
  if (!r) throw notFound('Report not found.');
  if (removeContent) {
    if (r.target_type === 'room_message') {
      const m = await db.one(
        `UPDATE room_messages SET deleted_at = NOW(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL
         RETURNING (SELECT slug FROM chat_rooms WHERE id = room_id) AS slug`, [r.target_id, req.user.id]);
      const io = getIo();
      if (m && io) io.to('chat:' + m.slug).emit('room:message_deleted', { id: r.target_id, room: m.slug });
    } else if (r.target_type === 'message') {
      await db.query('UPDATE messages SET deleted_at = NOW() WHERE id = $1', [r.target_id]);
    } else if (r.target_type === 'item') {
      await db.query('UPDATE avatar_items SET enabled = FALSE WHERE id = $1', [r.target_id]);
    } else if (r.target_type === 'review') {
      const gm = String(r.snapshot || '').match(/^\[game (\d+)\]/);
      if (gm) await db.query('DELETE FROM game_reviews WHERE user_id = $1 AND game_id = $2', [r.target_id, Number(gm[1])]);
    }
  }
  await db.query(
    'UPDATE reports SET status = $1, resolved_by = $2, resolved_at = NOW() WHERE id = $3',
    [action === 'dismiss' ? 'dismissed' : 'resolved', req.user.id, id]);
  await logAction(req.user.id, r.target_user_id, action === 'dismiss' ? 'report_dismiss' : 'report_resolve', '', { reportId: id, removeContent });
  res.json({ ok: true });
}));

// ================= COMMUNITY ROOMS =================
router.get('/rooms', ah(async (_req, res) => {
  const rows = await db.many(`
    SELECT r.*, g.title AS game_title,
           (SELECT COUNT(*) FROM room_messages m WHERE m.room_id = r.id) AS message_count
      FROM chat_rooms r LEFT JOIN games g ON g.id = r.game_id ORDER BY r.game_id NULLS FIRST, r.id`);
  res.json({ rooms: rows.map((r) => ({
    id: r.id, slug: r.slug, name: r.name, description: r.description, locked: r.locked, isPublic: r.is_public,
    game: r.game_id ? { id: r.game_id, title: r.game_title } : null, messageCount: r.message_count,
  })) });
}));

router.post('/rooms', requireAdmin, ah(async (req, res) => {
  const name = str(req.body.name, { name: 'Name', required: true, max: 60 });
  const slug = slugify(req.body.slug || name).slice(0, 40);
  const description = str(req.body.description, { name: 'Description', max: 200 }) || '';
  if (!/^[a-z0-9-]{2,40}$/.test(slug)) throw bad('Invalid room slug.');
  try {
    const r = await db.one('INSERT INTO chat_rooms (slug, name, description) VALUES ($1, $2, $3) RETURNING *', [slug, name, description]);
    res.status(201).json({ room: r });
  } catch (err) {
    if (err.code === '23505') throw bad('A room with that slug already exists.');
    throw err;
  }
}));

router.patch('/rooms/:id', ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const locked = bool(req.body.locked);
  const isPublic = req.user.role === 'admin' ? bool(req.body.isPublic) : null;
  const name = req.user.role === 'admin' ? str(req.body.name, { max: 60 }) : null;
  const description = req.user.role === 'admin' ? str(req.body.description, { max: 200 }) : null;
  const r = await db.one(`
    UPDATE chat_rooms SET locked = COALESCE($1, locked), is_public = COALESCE($2, is_public),
                          name = COALESCE($3, name), description = COALESCE($4, description)
     WHERE id = $5 RETURNING *`, [locked, isPublic, name, description, id]);
  if (!r) throw notFound('Room not found.');
  await logAction(req.user.id, null, 'room_update', '', { roomId: id, locked, isPublic });
  res.json({ room: r });
}));

router.delete('/rooms/:id', requireAdmin, ah(async (req, res) => {
  const r = await db.one('DELETE FROM chat_rooms WHERE id = $1 AND game_id IS NULL RETURNING id', [int(req.params.id, { required: true, min: 1 })]);
  if (!r) throw bad('Room not found (game rooms are removed with their game).');
  res.json({ ok: true });
}));

// ================= ANNOUNCEMENTS =================
router.get('/announcements', ah(async (_req, res) => {
  const rows = await db.many(`
    SELECT a.*, u.username AS author FROM announcements a LEFT JOIN users u ON u.id = a.author_id ORDER BY a.created_at DESC LIMIT 100`);
  res.json({ announcements: rows.map((a) => ({ id: a.id, title: a.title, body: a.body, active: a.active, author: a.author, createdAt: a.created_at })) });
}));

router.post('/announcements', requireAdmin, ah(async (req, res) => {
  const title = str(req.body.title, { name: 'Title', required: true, max: 140 });
  const body = str(req.body.body, { name: 'Message', max: 2000 }) || '';
  const sendNotification = bool(req.body.notify) ?? true;
  const a = await db.one('INSERT INTO announcements (author_id, title, body) VALUES ($1, $2, $3) RETURNING *', [req.user.id, title, body]);
  let notified = 0;
  if (sendNotification) {
    const r = await db.query(`
      INSERT INTO notifications (user_id, type, title, body, link, data)
      SELECT u.id, 'announcement', $1, $2, '/', jsonb_build_object('announcementId', $3::bigint)
        FROM users u JOIN profiles p ON p.user_id = u.id
       WHERE u.status = 'active' AND p.notify_community`, [`📣 ${title}`.slice(0, 140), body.slice(0, 500), a.id]);
    notified = r.rowCount;
    const io = getIo();
    if (io) io.emit('announcement:new', { id: a.id, title: a.title, body: a.body, createdAt: a.created_at });
  }
  // Optional: also email players who allow community announcements (sent in the background, capped per announcement).
  let emailQueued = 0;
  if (bool(req.body.email) && emailEnabled()) {
    const recipients = await db.many(`
      SELECT u.email, u.username FROM users u JOIN profiles p ON p.user_id = u.id
       WHERE u.status = 'active' AND p.notify_community
       ORDER BY u.email_verified DESC, u.last_seen_at DESC NULLS LAST LIMIT $1`, [config.announcementEmailLimit]);
    emailQueued = recipients.length;
    (async () => {
      let sent = 0;
      for (const r of recipients) {
        if (await sendAnnouncement(r.email, r.username, title, body)) sent += 1;
        await new Promise((ok) => setTimeout(ok, 250)); // stay well under provider rate limits
      }
      console.log(`[announcement] emailed ${sent}/${recipients.length} players for "${title}"`);
    })().catch((e) => console.error('[announcement] email batch failed', e.message));
  }
  res.status(201).json({ announcement: a, notified, emailQueued });
}));

router.patch('/announcements/:id', requireAdmin, ah(async (req, res) => {
  const a = await db.one('UPDATE announcements SET active = $1 WHERE id = $2 RETURNING *',
    [!!bool(req.body.active), int(req.params.id, { required: true, min: 1 })]);
  if (!a) throw notFound('Announcement not found.');
  res.json({ announcement: a });
}));

router.delete('/announcements/:id', requireAdmin, ah(async (req, res) => {
  await db.query('DELETE FROM announcements WHERE id = $1', [int(req.params.id, { required: true, min: 1 })]);
  res.json({ ok: true });
}));

// ================= MODERATION LOG =================
router.get('/actions', ah(async (_req, res) => {
  const rows = await db.many(`
    SELECT a.*, m.username AS moderator, t.username AS target
      FROM moderation_actions a LEFT JOIN users m ON m.id = a.moderator_id LEFT JOIN users t ON t.id = a.target_user_id
     ORDER BY a.created_at DESC LIMIT 100`);
  res.json({ actions: rows.map((a) => ({ id: a.id, action: a.action, reason: a.reason, data: a.data, moderator: a.moderator, target: a.target, createdAt: a.created_at })) });
}));

module.exports = router;
