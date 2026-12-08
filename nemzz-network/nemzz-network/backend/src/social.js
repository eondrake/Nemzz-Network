'use strict';
const db = require('./db');
const { forbidden } = require('./util');

/** Compact public user object. Never includes email or private settings. */
function publicUser(r, prefix = '') {
  if (!r || r[prefix + 'id'] == null) return null;
  return {
    id: r[prefix + 'id'],
    username: r[prefix + 'username'],
    displayName: r[prefix + 'display_name'] || r[prefix + 'username'],
    avatarUrl: r[prefix + 'avatar_url'] || null,
    avatarPreset: r[prefix + 'avatar_preset'] || 'violet',
    role: r[prefix + 'role'] || 'user',
  };
}

const USER_COLS = (alias = 'u', p = 'p', prefix = '') => `
  ${alias}.id AS ${prefix}id, ${alias}.username AS ${prefix}username, ${alias}.role AS ${prefix}role,
  ${p}.display_name AS ${prefix}display_name, ${p}.avatar_url AS ${prefix}avatar_url, ${p}.avatar_preset AS ${prefix}avatar_preset`;

async function isBlockedEither(a, b) {
  const r = await db.one(
    `SELECT 1 AS x FROM blocked_users
      WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1`, [a, b]);
  return !!r;
}

async function areFriends(a, b) {
  const r = await db.one(
    'SELECT 1 AS x FROM friendships WHERE user_a = LEAST($1::bigint, $2::bigint) AND user_b = GREATEST($1::bigint, $2::bigint)', [a, b]);
  return !!r;
}

async function friendIds(userId) {
  const rows = await db.many(
    `SELECT CASE WHEN user_a = $1 THEN user_b ELSE user_a END AS id
       FROM friendships WHERE user_a = $1 OR user_b = $1`, [userId]);
  return rows.map((r) => r.id);
}

async function relationship(me, other) {
  if (!me) return null;
  if (me === other) return { self: true };
  const r = await db.one(`
    SELECT
      EXISTS (SELECT 1 FROM friendships WHERE user_a = LEAST($1::bigint,$2::bigint) AND user_b = GREATEST($1::bigint,$2::bigint)) AS is_friend,
      EXISTS (SELECT 1 FROM blocked_users WHERE blocker_id = $1 AND blocked_id = $2) AS blocked_by_me,
      EXISTS (SELECT 1 FROM blocked_users WHERE blocker_id = $2 AND blocked_id = $1) AS blocked_me,
      EXISTS (SELECT 1 FROM follows WHERE follower_id = $1 AND followed_id = $2) AS following,
      (SELECT id FROM friend_requests WHERE sender_id = $1 AND receiver_id = $2 AND status = 'pending' LIMIT 1) AS outgoing_id,
      (SELECT id FROM friend_requests WHERE sender_id = $2 AND receiver_id = $1 AND status = 'pending' LIMIT 1) AS incoming_id`,
  [me, other]);
  return {
    self: false,
    isFriend: r.is_friend,
    blockedByMe: r.blocked_by_me,
    blockedMe: r.blocked_me,
    following: r.following,
    outgoingRequestId: r.outgoing_id,
    incomingRequestId: r.incoming_id,
  };
}

/** Throws a friendly 403 if senderId may not start/continue a private chat with recipientId. */
async function assertCanMessage(senderId, recipientId) {
  if (senderId === recipientId) throw forbidden('You cannot message yourself.');
  const r = await db.one(
    `SELECT u.status, p.who_can_message FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`, [recipientId]);
  if (!r) throw forbidden('That player does not exist.');
  if (r.status !== 'active') throw forbidden('That player is not available.');
  if (await isBlockedEither(senderId, recipientId)) throw forbidden('You cannot message this player.');
  if (r.who_can_message === 'nobody') throw forbidden('This player is not accepting messages.');
  if (r.who_can_message === 'friends' && !(await areFriends(senderId, recipientId))) {
    throw forbidden('This player only accepts messages from friends.');
  }
}

module.exports = { publicUser, USER_COLS, isBlockedEither, areFriends, friendIds, relationship, assertCanMessage };
