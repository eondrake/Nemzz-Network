'use strict';
/**
 * In-memory presence for ONE server instance (Render web service).
 * Tracks which users have at least one connected socket and which game they are playing.
 */
const users = new Map(); // userId -> { sockets:Set<string>, playing:number|null, showOnline:boolean }

function add(userId, socketId, showOnline) {
  let u = users.get(userId);
  const first = !u;
  if (!u) {
    u = { sockets: new Set(), playing: null, showOnline: !!showOnline };
    users.set(userId, u);
  }
  u.sockets.add(socketId);
  return first;
}

function remove(userId, socketId) {
  const u = users.get(userId);
  if (!u) return false;
  u.sockets.delete(socketId);
  if (u.sockets.size === 0) {
    users.delete(userId);
    return true;
  }
  return false;
}

const isOnline = (userId) => users.has(userId);

function setPlaying(userId, gameId) {
  const u = users.get(userId);
  if (u) u.playing = gameId || null;
}

function setShowOnline(userId, show) {
  const u = users.get(userId);
  if (u) u.showOnline = !!show;
}

/** What OTHER people are allowed to see about this user. */
function visibleStatus(userId) {
  const u = users.get(userId);
  if (!u || !u.showOnline) return { online: false, playing: null };
  return { online: true, playing: u.playing };
}

function playingCounts() {
  const counts = new Map();
  for (const u of users.values()) if (u.playing) counts.set(u.playing, (counts.get(u.playing) || 0) + 1);
  return counts;
}

const onlineCount = () => users.size;
const onlineIds = () => [...users.keys()];

module.exports = { add, remove, isOnline, onlineIds, setPlaying, setShowOnline, visibleStatus, playingCounts, onlineCount };
