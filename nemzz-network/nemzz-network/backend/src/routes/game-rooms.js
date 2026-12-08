'use strict';
const express = require('express');
const db = require('../db');
const rooms = require('../game-rooms');
const { requireAuth } = require('../auth');
const { ah, bad, forbidden, notFound, int, str, bool, rateLimit, hit, HttpError } = require('../util');
const { publicUser, USER_COLS, areFriends, isBlockedEither } = require('../social');
const { cleanMessage } = require('../moderation');
const { notify, getIo } = require('../notify');

const router = express.Router();

// ---------- browse public rooms ----------
router.get('/', ah(async (req, res) => {
  const gameId = int(req.query.gameId, { min: 1 }) || null;
  const rows = await db.many(`${rooms.ROOM_SELECT}
    WHERE gr.status <> 'closed' AND NOT gr.is_private AND g.enabled AND ($1::bigint IS NULL OR gr.game_id = $1)
    ORDER BY gr.created_at DESC LIMIT 50`, [gameId]);
  res.json({ rooms: rows.map(rooms.presentRoomSummary) });
}));

router.get('/mine', requireAuth, ah(async (req, res) => {
  const rows = await db.many(`${rooms.ROOM_SELECT}
    JOIN game_room_members me ON me.room_id = gr.id AND me.user_id = $1
    WHERE gr.status <> 'closed' ORDER BY gr.created_at DESC`, [req.user.id]);
  res.json({ rooms: rows.map(rooms.presentRoomSummary) });
}));

// ---------- invite a friend to play a game (no room) ----------
router.post('/invite-game', requireAuth, rateLimit({ name: 'ginv', max: 30, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const gameId = int(req.body.gameId, { name: 'Game', min: 1, required: true });
  const userId = int(req.body.userId, { name: 'Friend', min: 1, required: true });
  const game = await db.one('SELECT id, slug, title FROM games WHERE id = $1 AND enabled', [gameId]);
  if (!game) throw notFound('Game not found.');
  if (!(await areFriends(req.user.id, userId))) throw forbidden('You can only invite friends.');
  if (await isBlockedEither(req.user.id, userId)) throw forbidden('You cannot invite this player.');
  await notify(userId, {
    type: 'game_invite', title: `${req.user.username} invited you to play ${game.title}`,
    link: `/game/${game.slug}`, actorId: req.user.id, data: { gameSlug: game.slug, gameTitle: game.title },
  });
  res.json({ ok: true });
}));

// ---------- create ----------
router.post('/', requireAuth, rateLimit({ name: 'room-create', max: 20, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const gameId = int(req.body.gameId, { name: 'Game', min: 1, required: true });
  const name = str(req.body.name, { name: 'Room name', max: 60 }) || null;
  const capacity = int(req.body.capacity, { name: 'Capacity', min: 2, max: 100 });
  const isPrivate = bool(req.body.isPrivate) || false;
  const state = await rooms.createRoom(req.user, { gameId, name, capacity, isPrivate });
  res.status(201).json({ room: state });
}));

// ---------- room detail ----------
router.get('/:code', requireAuth, ah(async (req, res) => {
  const r = await rooms.findByCode(req.params.code);
  const state = await rooms.roomState(r.id);
  const member = await rooms.isMember(r.id, req.user.id);
  res.json({ room: state, isMember: member });
}));

router.post('/:code/join', requireAuth, rateLimit({ name: 'room-join', max: 60, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const r = await rooms.findByCode(req.params.code);
  if (r.status === 'closed') throw notFound('This room has closed.');
  if (!(await rooms.isMember(r.id, req.user.id))) await rooms.leaveAllRooms(req.user.id, r.id);
  const state = await rooms.joinRoom(r.id, req.user);
  res.json({ room: state });
}));

router.post('/:code/leave', requireAuth, ah(async (req, res) => {
  const r = await rooms.findByCode(req.params.code);
  await rooms.leaveRoom(r.id, req.user.id);
  res.json({ ok: true });
}));

router.post('/:code/kick', requireAuth, ah(async (req, res) => {
  const r = await rooms.findByCode(req.params.code);
  if (r.host_id !== req.user.id) throw forbidden('Only the host can remove players.');
  const userId = int(req.body.userId, { name: 'Player', min: 1, required: true });
  if (userId === req.user.id) throw bad('Use Leave to exit your own room.');
  await rooms.leaveRoom(r.id, userId, { kickedBy: req.user.id });
  res.json({ ok: true });
}));

router.post('/:code/ready', requireAuth, ah(async (req, res) => {
  const r = await rooms.findByCode(req.params.code);
  const ready = bool(req.body.ready);
  const upd = await db.query('UPDATE game_room_members SET ready = $1 WHERE room_id = $2 AND user_id = $3', [!!ready, r.id, req.user.id]);
  if (upd.rowCount === 0) throw forbidden('You are not in this room.');
  res.json({ room: await rooms.broadcast(r.id) });
}));

router.post('/:code/start', requireAuth, ah(async (req, res) => {
  const r = await rooms.findByCode(req.params.code);
  if (r.host_id !== req.user.id) throw forbidden('Only the host can start the game.');
  if (r.status === 'closed') throw notFound('This room has closed.');
  await db.query("UPDATE game_rooms SET status = 'playing' WHERE id = $1", [r.id]);
  const state = await rooms.broadcast(r.id);
  const io = getIo();
  if (io) io.to('groom:' + r.id).emit('game_room:started', { roomId: r.id, code: r.code, game: state.game });
  res.json({ room: state });
}));

router.post('/:code/settings', requireAuth, ah(async (req, res) => {
  const r = await rooms.findByCode(req.params.code);
  if (r.host_id !== req.user.id) throw forbidden('Only the host can change room settings.');
  const name = str(req.body.name, { name: 'Room name', max: 60 });
  const isPrivate = bool(req.body.isPrivate);
  const status = req.body.status === 'open' ? 'open' : null;
  await db.query(`UPDATE game_rooms SET name = COALESCE($1, name), is_private = COALESCE($2, is_private), status = COALESCE($3, status)
                   WHERE id = $4 AND status <> 'closed'`, [name, isPrivate, status, r.id]);
  res.json({ room: await rooms.broadcast(r.id) });
}));

// ---------- room chat ----------
router.get('/:code/messages', requireAuth, ah(async (req, res) => {
  const r = await rooms.findByCode(req.params.code);
  if (!(await rooms.isMember(r.id, req.user.id))) throw forbidden('Join the room to see its chat.');
  const rows = await db.many(`
    SELECT m.id, m.body, m.created_at, ${USER_COLS()}
      FROM game_room_messages m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN profiles p ON p.user_id = u.id
     WHERE m.room_id = $1 ORDER BY m.id DESC LIMIT 50`, [r.id]);
  res.json({ messages: rows.reverse().map((m) => ({ id: m.id, body: m.body, createdAt: m.created_at, user: publicUser(m) })) });
}));

router.post('/:code/messages', requireAuth, ah(async (req, res) => {
  if (!hit(`groom-msg:${req.user.id}`, 8, 10_000)) throw new HttpError(429, 'Slow down a little.', 'rate_limited');
  const r = await rooms.findByCode(req.params.code);
  if (!(await rooms.isMember(r.id, req.user.id))) throw forbidden('Join the room to chat.');
  const body = cleanMessage(req.body.body, { userId: req.user.id, max: 500, scope: 'room' });
  const m = await db.one('INSERT INTO game_room_messages (room_id, user_id, body) VALUES ($1, $2, $3) RETURNING id, body, created_at', [r.id, req.user.id, body]);
  const out = {
    id: m.id, roomId: r.id, body: m.body, createdAt: m.created_at,
    user: { id: req.user.id, username: req.user.username, displayName: req.user.display_name || req.user.username, avatarUrl: req.user.avatar_url, avatarPreset: req.user.avatar_preset, role: req.user.role },
  };
  const io = getIo();
  if (io) io.to('groom:' + r.id).emit('game_room:message', out);
  res.status(201).json({ message: out });
}));

// ---------- invite a friend into the room ----------
router.post('/:code/invite', requireAuth, rateLimit({ name: 'room-inv', max: 40, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const r = await rooms.findByCode(req.params.code);
  if (!(await rooms.isMember(r.id, req.user.id))) throw forbidden('Join the room first.');
  const userId = int(req.body.userId, { name: 'Friend', min: 1, required: true });
  if (!(await areFriends(req.user.id, userId))) throw forbidden('You can only invite friends.');
  if (await isBlockedEither(req.user.id, userId)) throw forbidden('You cannot invite this player.');
  await notify(userId, {
    type: 'room_invite', title: `${req.user.username} invited you to a ${r.game_title} room`,
    body: `Room "${r.name}" · code ${r.code}`, link: `/room/${r.code}`, actorId: req.user.id,
    data: { code: r.code, gameSlug: r.game_slug, gameTitle: r.game_title, roomName: r.name },
  });
  res.json({ ok: true });
}));

module.exports = router;
