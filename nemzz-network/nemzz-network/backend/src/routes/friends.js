'use strict';
const express = require('express');
const db = require('../db');
const presence = require('../presence');
const { requireAuth } = require('../auth');
const { ah, bad, notFound, forbidden, int, str, rateLimit } = require('../util');
const { publicUser, USER_COLS, isBlockedEither, areFriends } = require('../social');
const { notify, emitToUsers } = require('../notify');

const router = express.Router();
router.use(requireAuth);

const changed = (...ids) => emitToUsers(ids, 'friends:changed', {});

async function makeFriends(client, a, b) {
  await client.query(
    'INSERT INTO friendships (user_a, user_b) VALUES (LEAST($1::bigint, $2::bigint), GREATEST($1::bigint, $2::bigint)) ON CONFLICT DO NOTHING',
    [a, b]);
}

// ---------- lists ----------
router.get('/', ah(async (req, res) => {
  const rows = await db.many(`
    SELECT ${USER_COLS()}, f.created_at AS friends_since, u.last_seen_at, p.show_online
      FROM friendships f
      JOIN users u ON u.id = CASE WHEN f.user_a = $1 THEN f.user_b ELSE f.user_a END
      JOIN profiles p ON p.user_id = u.id
     WHERE (f.user_a = $1 OR f.user_b = $1) AND u.status = 'active'
     ORDER BY u.username`, [req.user.id]);
  const playingIds = rows.map((r) => presence.visibleStatus(r.id).playing).filter(Boolean);
  const games = playingIds.length
    ? await db.many('SELECT id, slug, title FROM games WHERE id = ANY($1::bigint[])', [playingIds]) : [];
  const gmap = new Map(games.map((g) => [g.id, g]));
  res.json({
    friends: rows.map((r) => {
      const st = presence.visibleStatus(r.id);
      return {
        ...publicUser(r),
        friendsSince: r.friends_since,
        online: st.online,
        playing: st.playing ? gmap.get(st.playing) || null : null,
        lastSeenAt: r.show_online ? r.last_seen_at : null,
      };
    }),
  });
}));

router.get('/requests', ah(async (req, res) => {
  const incoming = await db.many(`
    SELECT fr.id AS request_id, fr.created_at AS requested_at, ${USER_COLS()}
      FROM friend_requests fr JOIN users u ON u.id = fr.sender_id JOIN profiles p ON p.user_id = u.id
     WHERE fr.receiver_id = $1 AND fr.status = 'pending' AND u.status = 'active'
     ORDER BY fr.created_at DESC`, [req.user.id]);
  const outgoing = await db.many(`
    SELECT fr.id AS request_id, fr.created_at AS requested_at, ${USER_COLS()}
      FROM friend_requests fr JOIN users u ON u.id = fr.receiver_id JOIN profiles p ON p.user_id = u.id
     WHERE fr.sender_id = $1 AND fr.status = 'pending'
     ORDER BY fr.created_at DESC`, [req.user.id]);
  const map = (r) => ({ id: r.request_id, createdAt: r.requested_at, user: publicUser(r) });
  res.json({ incoming: incoming.map(map), outgoing: outgoing.map(map) });
}));

router.get('/blocked', ah(async (req, res) => {
  const rows = await db.many(`
    SELECT ${USER_COLS()}, b.created_at AS blocked_at
      FROM blocked_users b JOIN users u ON u.id = b.blocked_id JOIN profiles p ON p.user_id = u.id
     WHERE b.blocker_id = $1 ORDER BY b.created_at DESC`, [req.user.id]);
  res.json({ blocked: rows.map((r) => ({ ...publicUser(r), blockedAt: r.blocked_at })) });
}));

// ---------- send request ----------
router.post('/requests', rateLimit({ name: 'freq', max: 30, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const me = req.user.id;
  let target;
  if (req.body.userId !== undefined) {
    const id = int(req.body.userId, { name: 'User', min: 1, required: true });
    target = await db.one(`SELECT u.id, u.username, u.status, p.who_can_friend FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`, [id]);
  } else {
    const username = str(req.body.username, { name: 'Username', required: true, max: 20 });
    target = await db.one(`SELECT u.id, u.username, u.status, p.who_can_friend FROM users u JOIN profiles p ON p.user_id = u.id WHERE LOWER(u.username) = LOWER($1)`, [username]);
  }
  if (!target || target.status !== 'active') throw notFound('Player not found.');
  if (target.id === me) throw bad('You cannot add yourself as a friend.');
  if (await isBlockedEither(me, target.id)) throw forbidden('You cannot send a friend request to this player.');
  if (await areFriends(me, target.id)) throw bad('You are already friends.');

  // If they already sent ME a request, accept it instead of creating a duplicate.
  const reverse = await db.one(
    "SELECT id FROM friend_requests WHERE sender_id = $1 AND receiver_id = $2 AND status = 'pending'", [target.id, me]);
  if (reverse) {
    await db.tx(async (c) => {
      await c.query("UPDATE friend_requests SET status = 'accepted', responded_at = NOW() WHERE id = $1", [reverse.id]);
      await makeFriends(c, me, target.id);
    });
    await notify(target.id, { type: 'friend_accepted', title: `${req.user.username} accepted your friend request`, link: `/profile/${req.user.username}`, actorId: me });
    changed(me, target.id);
    return res.json({ status: 'accepted' });
  }

  if (target.who_can_friend === 'nobody') throw forbidden('This player is not accepting friend requests.');
  let request;
  try {
    request = await db.one(
      'INSERT INTO friend_requests (sender_id, receiver_id) VALUES ($1, $2) RETURNING id, created_at', [me, target.id]);
  } catch (err) {
    if (err.code === '23505') throw bad('A friend request is already pending.');
    throw err;
  }
  await notify(target.id, {
    type: 'friend_request', title: `${req.user.username} sent you a friend request`, link: '/friends/requests',
    actorId: me, data: { requestId: request.id },
  });
  changed(me, target.id);
  res.status(201).json({ status: 'pending', requestId: request.id });
}));

// ---------- respond ----------
async function loadRequest(id) {
  const r = await db.one('SELECT * FROM friend_requests WHERE id = $1', [id]);
  if (!r || r.status !== 'pending') throw notFound('This friend request is no longer pending.');
  return r;
}

router.post('/requests/:id/accept', ah(async (req, res) => {
  const r = await loadRequest(int(req.params.id, { required: true, min: 1 }));
  if (r.receiver_id !== req.user.id) throw forbidden();
  if (await isBlockedEither(r.sender_id, r.receiver_id)) throw forbidden('You cannot accept this request.');
  await db.tx(async (c) => {
    const upd = await c.query("UPDATE friend_requests SET status = 'accepted', responded_at = NOW() WHERE id = $1 AND status = 'pending'", [r.id]);
    if (upd.rowCount === 0) throw notFound('This friend request is no longer pending.');
    await makeFriends(c, r.sender_id, r.receiver_id);
  });
  await notify(r.sender_id, { type: 'friend_accepted', title: `${req.user.username} accepted your friend request`, link: `/profile/${req.user.username}`, actorId: req.user.id });
  changed(r.sender_id, r.receiver_id);
  res.json({ ok: true });
}));

router.post('/requests/:id/decline', ah(async (req, res) => {
  const r = await loadRequest(int(req.params.id, { required: true, min: 1 }));
  if (r.receiver_id !== req.user.id) throw forbidden();
  await db.query("UPDATE friend_requests SET status = 'declined', responded_at = NOW() WHERE id = $1", [r.id]);
  changed(r.sender_id, r.receiver_id);
  res.json({ ok: true });
}));

router.post('/requests/:id/cancel', ah(async (req, res) => {
  const r = await loadRequest(int(req.params.id, { required: true, min: 1 }));
  if (r.sender_id !== req.user.id) throw forbidden();
  await db.query("UPDATE friend_requests SET status = 'cancelled', responded_at = NOW() WHERE id = $1", [r.id]);
  changed(r.sender_id, r.receiver_id);
  res.json({ ok: true });
}));

// ---------- remove friend ----------
router.delete('/:userId', ah(async (req, res) => {
  const other = int(req.params.userId, { required: true, min: 1 });
  await db.query('DELETE FROM friendships WHERE user_a = LEAST($1::bigint, $2::bigint) AND user_b = GREATEST($1::bigint, $2::bigint)', [req.user.id, other]);
  changed(req.user.id, other);
  res.json({ ok: true });
}));

// ---------- block / unblock ----------
router.post('/block/:userId', rateLimit({ name: 'block', max: 60, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const me = req.user.id;
  const other = int(req.params.userId, { required: true, min: 1 });
  if (other === me) throw bad('You cannot block yourself.');
  const exists = await db.one('SELECT id FROM users WHERE id = $1', [other]);
  if (!exists) throw notFound('Player not found.');
  await db.tx(async (c) => {
    await c.query('INSERT INTO blocked_users (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [me, other]);
    await c.query('DELETE FROM friendships WHERE user_a = LEAST($1::bigint, $2::bigint) AND user_b = GREATEST($1::bigint, $2::bigint)', [me, other]);
    await c.query(`UPDATE friend_requests SET status = 'cancelled', responded_at = NOW()
                    WHERE status = 'pending' AND ((sender_id = $1 AND receiver_id = $2) OR (sender_id = $2 AND receiver_id = $1))`, [me, other]);
    await c.query('DELETE FROM follows WHERE (follower_id = $1 AND followed_id = $2) OR (follower_id = $2 AND followed_id = $1)', [me, other]);
  });
  changed(me, other);
  res.json({ ok: true });
}));

router.delete('/block/:userId', ah(async (req, res) => {
  const other = int(req.params.userId, { required: true, min: 1 });
  await db.query('DELETE FROM blocked_users WHERE blocker_id = $1 AND blocked_id = $2', [req.user.id, other]);
  changed(req.user.id);
  res.json({ ok: true });
}));

module.exports = router;
