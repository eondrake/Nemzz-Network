'use strict';
const db = require('./db');

let io = null;
const setIo = (instance) => { io = instance; };
const getIo = () => io;

function emitToUser(userId, event, payload) {
  if (io && userId) io.to('user:' + userId).emit(event, payload);
}
function emitToUsers(ids, event, payload) {
  const rooms = [...new Set(ids)].filter(Boolean).map((id) => 'user:' + id);
  if (io && rooms.length) io.to(rooms).emit(event, payload);
}

// Which profile setting controls each notification type (moderation notices always go through).
const PREF_COLUMN = {
  friend_request: 'notify_friend_requests',
  friend_accepted: 'notify_friend_requests',
  friend_online: 'notify_friend_requests',
  message: 'notify_messages',
  game_invite: 'notify_invites',
  room_invite: 'notify_invites',
  announcement: 'notify_community',
};

function presentNotification(n, actor) {
  return {
    id: n.id,
    type: n.type,
    title: n.title,
    body: n.body,
    link: n.link,
    data: n.data || {},
    read: !!n.read_at,
    createdAt: n.created_at,
    actor: actor || (n.actor_id ? {
      id: n.actor_id, username: n.actor_username, displayName: n.actor_display_name || n.actor_username,
      avatarUrl: n.actor_avatar_url, avatarPreset: n.actor_avatar_preset,
    } : null),
  };
}

/** Create a persistent notification (respecting the user's preferences) and push it in real time. */
async function notify(userId, { type, title, body = '', link = null, actorId = null, data = {} }) {
  const col = PREF_COLUMN[type];
  if (col) {
    // col comes from the fixed map above — never from user input.
    const p = await db.one(`SELECT ${col} AS enabled FROM profiles WHERE user_id = $1`, [userId]);
    if (!p || !p.enabled) return null;
  }
  const n = await db.one(
    `INSERT INTO notifications (user_id, type, title, body, link, actor_id, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [userId, type, title.slice(0, 140), String(body).slice(0, 500), link, actorId, data],
  );
  let actor = null;
  if (actorId) {
    const a = await db.one(
      `SELECT u.id, u.username, p.display_name, p.avatar_url, p.avatar_preset
         FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`, [actorId]);
    if (a) actor = { id: a.id, username: a.username, displayName: a.display_name || a.username, avatarUrl: a.avatar_url, avatarPreset: a.avatar_preset };
  }
  const out = presentNotification(n, actor);
  emitToUser(userId, 'notification:new', out);
  return out;
}

module.exports = { setIo, getIo, emitToUser, emitToUsers, notify, presentNotification };
