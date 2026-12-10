'use strict';
const { Server } = require('socket.io');
const db = require('./db');
const presence = require('./presence');
const chatState = require('./chat-state');
const gameRooms = require('./game-rooms');
const { loadSession } = require('./auth');
const { setIo, emitToUser, emitToUsers, notify } = require('./notify');
const { friendIds } = require('./social');
const { hit } = require('./util');
const calls = require('./calls');
const { maskProfanity } = require('./moderation');

let io = null;
const leaveTimers = new Map();   // userId -> timeout (grace period before leaving game rooms)
const onlineNotified = new Map(); // userId -> timestamp of last "friend online" notification
const RECONNECT_GRACE_MS = 60_000;

const ack = (fn, payload) => { if (typeof fn === 'function') fn(payload); };

async function broadcastPresence(userId) {
  const status = presence.visibleStatus(userId);
  let playing = null;
  if (status.playing) playing = await db.one('SELECT id, slug, title FROM games WHERE id = $1', [status.playing]);
  const friends = await friendIds(userId);
  emitToUsers(friends, 'presence:update', { userId, online: status.online, playing });
}

async function announceOnline(user) {
  const last = onlineNotified.get(user.id) || 0;
  if (Date.now() - last < 6 * 3_600_000) return;
  onlineNotified.set(user.id, Date.now());
  if (!presence.visibleStatus(user.id).online) return;
  const friends = (await friendIds(user.id)).filter((id) => presence.isOnline(id));
  for (const fid of friends) {
    await notify(fid, { type: 'friend_online', title: `${user.username} is now online`, link: `/profile/${user.username}`, actorId: user.id }).catch(() => {});
  }
}

function emitRoomOnline(slug) {
  io.to('chat:' + slug).emit('room:online', { room: slug, online: chatState.count(slug) });
}

function leaveChat(socket) {
  const slug = socket.data.chatSlug;
  if (!slug) return;
  socket.leave('chat:' + slug);
  chatState.leave(slug, socket.data.chatKey);
  socket.data.chatSlug = null;
  emitRoomOnline(slug);
}

function init(httpServer, corsOrigin) {
  io = new Server(httpServer, {
    cors: { origin: corsOrigin, methods: ['GET', 'POST'] },
    transports: ['websocket', 'polling'], // WebSocket first, HTTP long-polling as fallback
    maxHttpBufferSize: 64 * 1024,
    pingInterval: 25_000,
    pingTimeout: 20_000,
    connectionStateRecovery: { maxDisconnectionDuration: 2 * 60_000, skipMiddlewares: false },
  });
  setIo(io);

  // ---------- authentication ----------
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth && socket.handshake.auth.token;
      if (token) {
        const s = await loadSession(token);
        if (!s) return next(new Error('unauthorized'));
        if (s.status === 'suspended') return next(new Error('suspended'));
        socket.data.user = {
          id: s.id, username: s.username, role: s.role, display_name: s.display_name,
          avatar_url: s.avatar_url, avatar_preset: s.avatar_preset,
        };
        socket.data.sessionId = s.session_id;
      }
      next();
    } catch (err) {
      console.error('[socket] auth error', err.message);
      next(new Error('server_error'));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user || null;
    socket.data.chatKey = user ? 'u' + user.id : 's' + socket.id;
    socket.data.convCache = new Map();

    // ---------- community chat subscription ----------
    socket.on('chat:subscribe', async (payload, cb) => {
      try {
        const slug = String(payload?.slug || '').slice(0, 40);
        const room = await db.one(`
          SELECT r.slug FROM chat_rooms r LEFT JOIN games g ON g.id = r.game_id
           WHERE r.slug = $1 AND r.is_public AND (r.game_id IS NULL OR g.enabled)`, [slug]);
        if (!room) return ack(cb, { ok: false, error: 'Room not found' });
        if (socket.data.chatSlug === slug) return ack(cb, { ok: true, online: chatState.count(slug) });
        leaveChat(socket);
        socket.join('chat:' + slug);
        socket.data.chatSlug = slug;
        chatState.join(slug, socket.data.chatKey);
        emitRoomOnline(slug);
        ack(cb, { ok: true, online: chatState.count(slug) });
      } catch (err) {
        ack(cb, { ok: false, error: 'Server error' });
      }
    });
    socket.on('chat:unsubscribe', () => leaveChat(socket));

    if (!user) {
      socket.on('disconnect', () => leaveChat(socket));
      socket.emit('session:ready', { userId: null });
      return;
    }

    // ---------- authenticated handlers ----------
    socket.join('user:' + user.id);
    calls.register(io, socket, user);

    socket.on('dm:typing', async (payload, cb) => {
      try {
        if (!hit(`typing:${socket.id}`, 30, 10_000)) return;
        const convId = Number(payload?.conversationId);
        if (!Number.isInteger(convId) || convId < 1) return;
        let otherId = socket.data.convCache.get(convId);
        if (otherId === undefined) {
          const r = await db.one(`
            SELECT (SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND user_id <> $2 LIMIT 1) AS other_id
              FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, [convId, user.id]);
          otherId = r ? r.other_id : null;
          socket.data.convCache.set(convId, otherId);
        }
        if (otherId) emitToUser(otherId, 'dm:typing', { conversationId: convId, userId: user.id, typing: !!payload.typing });
        ack(cb, { ok: true });
      } catch (_) { /* ignore */ }
    });

    socket.on('presence:playing', async (payload, cb) => {
      try {
        if (!hit(`playing:${socket.id}`, 20, 60_000)) return;
        let gameId = payload && payload.gameId ? Number(payload.gameId) : null;
        if (gameId !== null) {
          if (!Number.isInteger(gameId) || gameId < 1) gameId = null;
          else if (!(await db.one('SELECT 1 AS x FROM games WHERE id = $1 AND enabled', [gameId]))) gameId = null;
        }
        presence.setPlaying(user.id, gameId);
        await broadcastPresence(user.id);
        ack(cb, { ok: true });
      } catch (_) { ack(cb, { ok: false }); }
    });

    socket.on('game_room:subscribe', async (payload, cb) => {
      try {
        const roomId = Number(payload?.roomId);
        if (!Number.isInteger(roomId) || !(await gameRooms.isMember(roomId, user.id))) return ack(cb, { ok: false, error: 'Not a member' });
        socket.join('groom:' + roomId);
        ack(cb, { ok: true, room: await gameRooms.roomState(roomId) });
      } catch (_) { ack(cb, { ok: false, error: 'Server error' }); }
    });

    /**
     * Multiplayer relay used by games (through the Nemzz SDK bridge in index.html).
     * The server validates membership, size and rate, then forwards to other room members.
     */
    socket.on('game:relay', async (payload, cb) => {
      try {
        if (!hit(`relay:${socket.id}`, 60, 1000)) return ack(cb, { ok: false, error: 'rate_limited' });
        const roomId = Number(payload?.roomId);
        const event = String(payload?.event || '');
        if (!Number.isInteger(roomId) || !/^[\w:.-]{1,40}$/.test(event)) return ack(cb, { ok: false, error: 'bad_request' });
        // In-game chat (bubble chat) is filtered like the rest of the site.
        if (event === 'chat') {
          const t = payload.data && typeof payload.data.text === 'string' ? payload.data.text.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
          if (!t || !hit(`gchat:${user.id}`, 8, 10_000)) return ack(cb, { ok: false, error: 'rate_limited' });
          payload.data = { text: maskProfanity(t) };
        }
        const size = JSON.stringify(payload.data === undefined ? null : payload.data).length;
        if (size > 16_000) return ack(cb, { ok: false, error: 'payload_too_large' });
        if (!(await gameRooms.isMember(roomId, user.id))) return ack(cb, { ok: false, error: 'not_member' });
        const msg = { roomId, event, data: payload.data === undefined ? null : payload.data, from: { id: user.id, username: user.username }, at: Date.now() };
        const to = payload.to ? Number(payload.to) : null;
        if (to) {
          if (!(await gameRooms.isMember(roomId, to))) return ack(cb, { ok: false, error: 'target_not_member' });
          io.to('user:' + to).emit('game:relay', msg);
        } else {
          socket.to('groom:' + roomId).emit('game:relay', msg);
        }
        ack(cb, { ok: true });
      } catch (_) { ack(cb, { ok: false, error: 'server_error' }); }
    });

    socket.on('disconnecting', () => {
      socket.data.gameRoomIds = [...socket.rooms].filter((r) => r.startsWith('groom:')).map((r) => Number(r.slice(6)));
    });

    socket.on('disconnect', async () => {
      leaveChat(socket);
      const last = presence.remove(user.id, socket.id);
      if (!last) return;
      try {
        await db.query('UPDATE users SET last_seen_at = NOW() WHERE id = $1', [user.id]);
        await broadcastPresence(user.id);
        for (const roomId of socket.data.gameRoomIds || []) await gameRooms.broadcast(roomId);
      } catch (_) { /* ignore */ }
      clearTimeout(leaveTimers.get(user.id));
      leaveTimers.set(user.id, setTimeout(() => {
        leaveTimers.delete(user.id);
        if (!presence.isOnline(user.id)) gameRooms.leaveAllRooms(user.id).catch((e) => console.error('[socket] leave rooms', e.message));
      }, RECONNECT_GRACE_MS));
    });

    // ---------- async setup after handlers are registered ----------
    (async () => {
      try {
        const prof = await db.one('SELECT show_online FROM profiles WHERE user_id = $1', [user.id]);
        const first = presence.add(user.id, socket.id, prof ? prof.show_online : true);
        clearTimeout(leaveTimers.get(user.id));
        leaveTimers.delete(user.id);
        const rooms = await db.many(`
          SELECT m.room_id FROM game_room_members m JOIN game_rooms gr ON gr.id = m.room_id
           WHERE m.user_id = $1 AND gr.status <> 'closed'`, [user.id]);
        rooms.forEach((r) => socket.join('groom:' + r.room_id));
        socket.emit('session:ready', { userId: user.id, gameRoomIds: rooms.map((r) => r.room_id), recovered: !!socket.recovered });
        if (first) {
          await db.query('UPDATE users SET last_seen_at = NOW() WHERE id = $1', [user.id]);
          await broadcastPresence(user.id);
          for (const r of rooms) await gameRooms.broadcast(r.room_id);
          announceOnline(user).catch(() => {});
        }
      } catch (err) {
        console.error('[socket] connection setup failed', err.message);
      }
    })();
  });

  // Periodically remove players who left game rooms without reconnecting (also cleans up after restarts).
  setTimeout(() => gameRooms.sweepOffline().catch(() => {}), 3 * 60_000).unref();
  setInterval(() => gameRooms.sweepOffline().catch(() => {}), 5 * 60_000).unref();

  return io;
}

module.exports = { init, broadcastPresence };
