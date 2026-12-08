'use strict';
/** Who is currently viewing each community chat room (one server instance). */
const rooms = new Map(); // slug -> Map(key -> count)   key = 'u<id>' or 's<socketId>' for guests

function join(slug, key) {
  let m = rooms.get(slug);
  if (!m) { m = new Map(); rooms.set(slug, m); }
  m.set(key, (m.get(key) || 0) + 1);
}
function leave(slug, key) {
  const m = rooms.get(slug);
  if (!m) return;
  const n = (m.get(key) || 0) - 1;
  if (n <= 0) m.delete(key); else m.set(key, n);
  if (m.size === 0) rooms.delete(slug);
}
const count = (slug) => (rooms.get(slug) ? rooms.get(slug).size : 0);

module.exports = { join, leave, count };
