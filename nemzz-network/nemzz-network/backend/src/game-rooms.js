'use strict';
/** Multiplayer room logic shared by the REST routes and the Socket.IO server. */
const db = require('./db');
const presence = require('./presence');
const { getIo, emitToUser } = require('./notify');
const { publicUser, USER_COLS } = require('./social');
const { bad, forbidden, notFound, HttpError } = require('./util');

const memberCache = new Map(); // roomId -> Set<userId>

async function refreshMembers(roomId) {
  const rows = await db.many('SELECT user_id FROM game_room_members WHERE room_id = $1', [roomId]);
  const set = new Set(rows.map((r) => r.user_id));
  if (set.size) memberCache.set(roomId, set); else memberCache.delete(roomId);
  return set;
}

async function isMember(roomId, userId) {
  const set = memberCache.get(roomId) || (await refreshMembers(roomId));
  return set.has(userId);
}

const ROOM_SELECT = `
  SELECT gr.*, g.slug AS game_slug, g.title AS game_title, g.thumbnail_url AS game_thumb, g.game_url,
         g.max_players, g.enabled AS game_enabled, g.supports_multiplayer,
         (SELECT COUNT(*) FROM game_room_members m WHERE m.room_id = gr.id) AS member_count,
         ${USER_COLS('hu', 'hp', 'host_')}
    FROM game_rooms gr
    JOIN games g ON g.id = gr.game_id
    LEFT JOIN users hu ON hu.id = gr.host_id
    LEFT JOIN profiles hp ON hp.user_id = hu.id`;

function presentRoomSummary(r) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    capacity: r.capacity,
    isPrivate: r.is_private,
    status: r.status,
    createdAt: r.created_at,
    memberCount: r.member_count,
    host: publicUser(r, 'host_'),
    game: { id: r.game_id, slug: r.game_slug, title: r.game_title, thumbnailUrl: r.game_thumb },
  };
}

async function roomState(roomId) {
  const r = await db.one(`${ROOM_SELECT} WHERE gr.id = $1`, [roomId]);
  if (!r) return null;
  const members = await db.many(`
    SELECT m.ready, m.joined_at, ${USER_COLS()}
      FROM game_room_members m JOIN users u ON u.id = m.user_id JOIN profiles p ON p.user_id = u.id
     WHERE m.room_id = $1 ORDER BY m.joined_at`, [roomId]);
  return {
    ...presentRoomSummary(r),
    game: { id: r.game_id, slug: r.game_slug, title: r.game_title, thumbnailUrl: r.game_thumb, gameUrl: r.game_url, maxPlayers: r.max_players },
    members: members.map((m) => ({
      user: publicUser(m), ready: m.ready, joinedAt: m.joined_at, connected: presence.isOnline(m.id),
    })),
  };
}

async function broadcast(roomId) {
  const io = getIo();
  const state = await roomState(roomId);
  if (io && state) io.to('groom:' + roomId).emit('game_room:update', state);
  return state;
}

async function findByCode(code) {
  const c = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (c.length !== 6) throw notFound('Room not found. Check the code and try again.');
  const r = await db.one(`${ROOM_SELECT} WHERE gr.code = $1`, [c]);
  if (!r) throw notFound('Room not found. Check the code and try again.');
  return r;
}

async function leaveRoom(roomId, userId, { kickedBy = null } = {}) {
  const result = await db.tx(async (c) => {
    const room = (await c.query('SELECT * FROM game_rooms WHERE id = $1 FOR UPDATE', [roomId])).rows[0];
    if (!room) return null;
    const del = await c.query('DELETE FROM game_room_members WHERE room_id = $1 AND user_id = $2', [roomId, userId]);
    if (del.rowCount === 0) return { room, changed: false };
    const next = (await c.query('SELECT user_id FROM game_room_members WHERE room_id = $1 ORDER BY joined_at LIMIT 1', [roomId])).rows[0];
    if (!next) {
      await c.query("UPDATE game_rooms SET status = 'closed', closed_at = NOW() WHERE id = $1", [roomId]);
      return { room, changed: true, closed: true };
    }
    if (room.host_id === userId) await c.query('UPDATE game_rooms SET host_id = $1 WHERE id = $2', [next.user_id, roomId]);
    return { room, changed: true, closed: false };
  });
  if (!result || !result.changed) return result;
  await refreshMembers(roomId);
  const io = getIo();
  if (io) io.in('user:' + userId).socketsLeave('groom:' + roomId);
  emitToUser(userId, 'game_room:left', { roomId, code: result.room.code, kicked: !!kickedBy });
  if (!result.closed) await broadcast(roomId);
  return result;
}

async function leaveAllRooms(userId, exceptRoomId = null) {
  const rows = await db.many(`
    SELECT m.room_id FROM game_room_members m JOIN game_rooms gr ON gr.id = m.room_id
     WHERE m.user_id = $1 AND gr.status <> 'closed' AND ($2::bigint IS NULL OR m.room_id <> $2)`, [userId, exceptRoomId]);
  for (const r of rows) await leaveRoom(r.room_id, userId);
}

async function joinRoom(roomId, user) {
  await db.tx(async (c) => {
    const room = (await c.query(`
      SELECT gr.*, g.enabled AS game_enabled FROM game_rooms gr JOIN games g ON g.id = gr.game_id
       WHERE gr.id = $1 FOR UPDATE OF gr`, [roomId])).rows[0];
    if (!room || room.status === 'closed') throw notFound('This room has closed.');
    if (!room.game_enabled) throw forbidden('This game is currently unavailable.');
    const already = (await c.query('SELECT 1 FROM game_room_members WHERE room_id = $1 AND user_id = $2', [roomId, user.id])).rows[0];
    if (already) return;
    const blocked = (await c.query(`
      SELECT 1 FROM blocked_users b JOIN game_room_members m ON m.room_id = $1
       WHERE (b.blocker_id = m.user_id AND b.blocked_id = $2) OR (b.blocker_id = $2 AND b.blocked_id = m.user_id) LIMIT 1`,
    [roomId, user.id])).rows[0];
    if (blocked) throw forbidden('You cannot join this room.');
    const count = (await c.query('SELECT COUNT(*) AS n FROM game_room_members WHERE room_id = $1', [roomId])).rows[0].n;
    if (count >= room.capacity) throw new HttpError(409, 'This room is full.', 'room_full');
    await c.query('INSERT INTO game_room_members (room_id, user_id) VALUES ($1, $2)', [roomId, user.id]);
  });
  await refreshMembers(roomId);
  const io = getIo();
  if (io) io.in('user:' + user.id).socketsJoin('groom:' + roomId);
  return broadcast(roomId);
}

async function createRoom(user, { gameId, name, capacity, isPrivate }) {
  const game = await db.one('SELECT id, title, enabled, supports_multiplayer, max_players FROM games WHERE id = $1', [gameId]);
  if (!game || !game.enabled) throw notFound('Game not found.');
  if (!game.supports_multiplayer) throw bad('This game does not support multiplayer rooms.');
  const cap = Math.min(capacity || game.max_players, game.max_players);
  if (cap < 2) throw bad('Room capacity must be at least 2 players.');
  await leaveAllRooms(user.id);
  const { roomCode } = require('./util');
  let room = null;
  for (let i = 0; i < 5 && !room; i++) {
    try {
      room = await db.tx(async (c) => {
        const r = (await c.query(
          `INSERT INTO game_rooms (code, name, game_id, host_id, capacity, is_private) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [roomCode(), name || `${user.username}'s room`, game.id, user.id, cap, !!isPrivate])).rows[0];
        await c.query('INSERT INTO game_room_members (room_id, user_id) VALUES ($1, $2)', [r.id, user.id]);
        return r;
      });
    } catch (err) {
      if (err.code !== '23505') throw err; // retry on code collision
    }
  }
  if (!room) throw new Error('Could not allocate a room code.');
  await refreshMembers(room.id);
  const io = getIo();
  if (io) io.in('user:' + user.id).socketsJoin('groom:' + room.id);
  return broadcast(room.id);
}

/** Remove members who have been offline (no socket) — runs periodically and after restarts. */
async function sweepOffline() {
  const rows = await db.many(`
    SELECT m.room_id, m.user_id FROM game_room_members m JOIN game_rooms gr ON gr.id = m.room_id
     WHERE gr.status <> 'closed' AND m.joined_at < NOW() - INTERVAL '2 minutes'`);
  for (const r of rows) {
    if (!presence.isOnline(r.user_id)) await leaveRoom(r.room_id, r.user_id).catch(() => {});
  }
}

module.exports = {
  isMember, refreshMembers, roomState, broadcast, findByCode, leaveRoom, leaveAllRooms, joinRoom, createRoom,
  presentRoomSummary, ROOM_SELECT, sweepOffline,
};
