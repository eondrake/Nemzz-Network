'use strict';
const express = require('express');
const db = require('../db');
const presence = require('../presence');
const { requireAuth, isStaff } = require('../auth');
const { ah, bad, notFound, forbidden, str, int, bool, oneOf, imageUrl, rateLimit } = require('../util');
const { publicUser, USER_COLS, relationship, isBlockedEither, friendIds } = require('../social');
const { GAME_SELECT, presentGame } = require('../games-util');
const { meResponse } = require('./auth');

const router = express.Router();
const AVATAR_PRESETS = ['violet', 'azure', 'ember', 'mint', 'rose', 'gold', 'void', 'aurora'];
const ACCENTS = ['violet', 'blue', 'cyan', 'pink', 'amber', 'emerald'];

const likePattern = (q) => '%' + q.toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c) + '%';

// ---------- search players ----------
router.get('/search', rateLimit({ name: 'usearch', max: 60, windowMs: 60_000 }), ah(async (req, res) => {
  const q = str(req.query.q, { name: 'Search', max: 40 }) || '';
  if (q.length < 1) return res.json({ users: [] });
  const me = req.user ? req.user.id : null;
  const rows = await db.many(`
    SELECT ${USER_COLS()}
      FROM users u JOIN profiles p ON p.user_id = u.id
     WHERE u.status = 'active'
       AND p.profile_visibility <> 'private'
       AND (LOWER(u.username) LIKE $1 OR LOWER(p.display_name) LIKE $1)
       AND ($2::bigint IS NULL OR NOT EXISTS (
             SELECT 1 FROM blocked_users b
              WHERE (b.blocker_id = $2 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $2)))
     ORDER BY (LOWER(u.username) = LOWER($3)) DESC, (LOWER(u.username) LIKE $4) DESC, u.username
     LIMIT 20`, [likePattern(q), me, q, q.toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c) + '%']);

  let friends = new Set(); let outgoing = new Set(); let incoming = new Set();
  if (me) {
    friends = new Set(await friendIds(me));
    const reqs = await db.many(
      `SELECT sender_id, receiver_id FROM friend_requests WHERE status = 'pending' AND (sender_id = $1 OR receiver_id = $1)`, [me]);
    reqs.forEach((r) => (r.sender_id === me ? outgoing.add(r.receiver_id) : incoming.add(r.sender_id)));
  }
  res.json({
    users: rows.map((r) => ({
      ...publicUser(r),
      ...presence.visibleStatus(r.id),
      relation: me ? (r.id === me ? 'self' : friends.has(r.id) ? 'friend' : outgoing.has(r.id) ? 'outgoing' : incoming.has(r.id) ? 'incoming' : 'none') : null,
    })),
  });
}));

// ---------- update my profile ----------
router.patch('/me/profile', requireAuth, rateLimit({ name: 'profile', max: 30, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const b = req.body || {};
  const sets = []; const vals = [];
  const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (b.displayName !== undefined) add('display_name', str(b.displayName, { name: 'Display name', max: 40 }) || req.user.username);
  if (b.bio !== undefined) add('bio', str(b.bio, { name: 'Bio', max: 500 }) || '');
  if (b.avatarUrl !== undefined) add('avatar_url', b.avatarUrl ? imageUrl(b.avatarUrl, 'Avatar') : null);
  if (b.avatarPreset !== undefined) add('avatar_preset', oneOf(b.avatarPreset, AVATAR_PRESETS, 'Avatar style'));
  if (b.bannerUrl !== undefined) add('banner_url', b.bannerUrl ? imageUrl(b.bannerUrl, 'Banner') : null);
  if (b.favoriteGameId !== undefined) {
    const gid = int(b.favoriteGameId, { name: 'Favorite game', min: 1 });
    if (gid) {
      const g = await db.one('SELECT id FROM games WHERE id = $1 AND enabled', [gid]);
      if (!g) throw bad('That game does not exist.');
    }
    add('favorite_game_id', gid);
  }
  if (!sets.length) throw bad('Nothing to update.');
  vals.push(req.user.id);
  await db.query(`UPDATE profiles SET ${sets.join(', ')}, updated_at = NOW() WHERE user_id = $${vals.length}`, vals);
  res.json({ user: await meResponse(req.user.id) });
}));

// ---------- update my settings ----------
router.patch('/me/settings', requireAuth, rateLimit({ name: 'settings', max: 60, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const b = req.body || {};
  const map = {
    profileVisibility: ['profile_visibility', (v) => oneOf(v, ['public', 'friends', 'private'], 'Profile visibility')],
    showOnline: ['show_online', bool],
    whoCanMessage: ['who_can_message', (v) => oneOf(v, ['everyone', 'friends', 'nobody'], 'Who can message')],
    whoCanFriend: ['who_can_friend', (v) => oneOf(v, ['everyone', 'nobody'], 'Who can send friend requests')],
    accentColor: ['accent_color', (v) => oneOf(v, ACCENTS, 'Accent color')],
    reduceMotion: ['reduce_motion', bool],
    compactMode: ['compact_mode', bool],
    notifyFriendRequests: ['notify_friend_requests', bool],
    notifyMessages: ['notify_messages', bool],
    notifyInvites: ['notify_invites', bool],
    notifyCommunity: ['notify_community', bool],
  };
  const sets = []; const vals = [];
  for (const [key, [col, fn]] of Object.entries(map)) {
    if (b[key] === undefined) continue;
    const v = fn(b[key]);
    if (v === null) continue;
    vals.push(v); sets.push(`${col} = $${vals.length}`);
  }
  if (!sets.length) throw bad('Nothing to update.');
  vals.push(req.user.id);
  await db.query(`UPDATE profiles SET ${sets.join(', ')}, updated_at = NOW() WHERE user_id = $${vals.length}`, vals);
  if (b.showOnline !== undefined) {
    presence.setShowOnline(req.user.id, !!b.showOnline);
    require('../socket').broadcastPresence(req.user.id).catch(() => {});
  }
  res.json({ user: await meResponse(req.user.id) });
}));

// ---------- follow ----------
router.post('/:id/follow', requireAuth, rateLimit({ name: 'follow', max: 60, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const id = int(req.params.id, { name: 'User', min: 1, required: true });
  if (id === req.user.id) throw bad('You cannot follow yourself.');
  const target = await db.one("SELECT id FROM users WHERE id = $1 AND status = 'active'", [id]);
  if (!target) throw notFound('Player not found.');
  if (await isBlockedEither(req.user.id, id)) throw forbidden('You cannot follow this player.');
  await db.query('INSERT INTO follows (follower_id, followed_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.user.id, id]);
  res.json({ ok: true });
}));

router.delete('/:id/follow', requireAuth, ah(async (req, res) => {
  const id = int(req.params.id, { name: 'User', min: 1, required: true });
  await db.query('DELETE FROM follows WHERE follower_id = $1 AND followed_id = $2', [req.user.id, id]);
  res.json({ ok: true });
}));

// ---------- public profile ----------
function achievementsFor(s, emailVerified) {
  const list = [
    ['first-game', 'First Launch', 'Play your first game', s.games_played, 1],
    ['explorer', 'Explorer', 'Play 5 different games', s.games_played, 5],
    ['dedicated', 'Dedicated', 'Launch games 25 times', s.total_plays, 25],
    ['collector', 'Collector', 'Favorite 5 games', s.favorites, 5],
    ['first-friend', 'Friendly', 'Make your first friend', s.friends, 1],
    ['squad', 'Squad Leader', 'Have 10 friends', s.friends, 10],
    ['critic', 'Critic', 'Write a game review', s.reviews, 1],
    ['voice', 'Community Voice', 'Send 10 community messages', s.community_messages, 10],
    ['verified', 'Verified', 'Connect your Google account', emailVerified ? 1 : 0, 1],
  ];
  return list.map(([id, name, description, value, goal]) => ({
    id, name, description, progress: Math.min(Number(value) || 0, goal), goal, unlocked: (Number(value) || 0) >= goal,
  }));
}

router.get('/:username', ah(async (req, res) => {
  const username = String(req.params.username || '').slice(0, 20);
  const r = await db.one(`
    SELECT u.id, u.username, u.role, u.status, u.created_at, u.email_verified, u.last_seen_at, p.*
      FROM users u JOIN profiles p ON p.user_id = u.id
     WHERE LOWER(u.username) = LOWER($1)`, [username]);
  if (!r) throw notFound('Player not found.');
  const me = req.user ? req.user.id : null;
  const rel = await relationship(me, r.id);
  const staff = isStaff(req.user);
  if (rel && rel.blockedMe && !staff) throw notFound('Player not found.');
  if (r.status === 'suspended' && !staff && me !== r.id) throw notFound('This account is unavailable.');

  const isSelf = me === r.id;
  const canView = isSelf || staff || r.profile_visibility === 'public' || (r.profile_visibility === 'friends' && rel && rel.isFriend);
  const base = {
    ...publicUser(r),
    joinedAt: r.created_at,
    status: staff || isSelf ? r.status : undefined,
    relationship: rel,
    profileVisibility: r.profile_visibility,
    ...((isSelf || canView) ? presence.visibleStatus(r.id) : { online: false, playing: null }),
  };
  if (isSelf) base.online = true;
  if (!canView) return res.json({ profile: { ...base, restricted: true } });

  const stats = await db.one(`
    SELECT
      (SELECT COUNT(*) FROM recently_played WHERE user_id = $1) AS games_played,
      (SELECT COALESCE(SUM(play_count), 0) FROM recently_played WHERE user_id = $1) AS total_plays,
      (SELECT COUNT(*) FROM favorites WHERE user_id = $1) AS favorites,
      (SELECT COUNT(*) FROM friendships WHERE user_a = $1 OR user_b = $1) AS friends,
      (SELECT COUNT(*) FROM follows WHERE followed_id = $1) AS followers,
      (SELECT COUNT(*) FROM follows WHERE follower_id = $1) AS following,
      (SELECT COUNT(*) FROM game_reviews WHERE user_id = $1) AS reviews,
      (SELECT COUNT(*) FROM room_messages WHERE user_id = $1 AND deleted_at IS NULL) AS community_messages`, [r.id]);

  const favorites = await db.many(`${GAME_SELECT}
    JOIN favorites f ON f.game_id = g.id AND f.user_id = $1
   WHERE g.enabled ORDER BY f.created_at DESC LIMIT 12`, [r.id]);
  const recent = await db.many(`${GAME_SELECT}
    JOIN recently_played rp ON rp.game_id = g.id AND rp.user_id = $1
   WHERE g.enabled ORDER BY rp.last_played_at DESC LIMIT 8`, [r.id]);
  const favoriteGame = r.favorite_game_id ? await db.one(`${GAME_SELECT} WHERE g.id = $1 AND g.enabled`, [r.favorite_game_id]) : null;
  const friends = await db.many(`
    SELECT ${USER_COLS()}
      FROM friendships f
      JOIN users u ON u.id = CASE WHEN f.user_a = $1 THEN f.user_b ELSE f.user_a END
      JOIN profiles p ON p.user_id = u.id
     WHERE (f.user_a = $1 OR f.user_b = $1) AND u.status = 'active'
     ORDER BY f.created_at DESC LIMIT 12`, [r.id]);
  const activity = await db.many(`
    SELECT * FROM (
      SELECT 'played' AS kind, rp.last_played_at AS at, g.slug, g.title, g.thumbnail_url, NULL::smallint AS rating
        FROM recently_played rp JOIN games g ON g.id = rp.game_id WHERE rp.user_id = $1 AND g.enabled
      UNION ALL
      SELECT 'favorited', f.created_at, g.slug, g.title, g.thumbnail_url, NULL::smallint
        FROM favorites f JOIN games g ON g.id = f.game_id WHERE f.user_id = $1 AND g.enabled
      UNION ALL
      SELECT 'reviewed', gr.updated_at, g.slug, g.title, g.thumbnail_url, gr.rating
        FROM game_reviews gr JOIN games g ON g.id = gr.game_id WHERE gr.user_id = $1 AND g.enabled
    ) a ORDER BY at DESC LIMIT 20`, [r.id]);

  const badges = [];
  if (r.role === 'admin') badges.push({ id: 'admin', name: 'Administrator' });
  if (r.role === 'moderator') badges.push({ id: 'moderator', name: 'Moderator' });
  if (r.email_verified) badges.push({ id: 'verified', name: 'Verified' });
  if (r.id <= 100) badges.push({ id: 'early', name: 'Early Member' });

  res.json({
    profile: {
      ...base,
      bio: r.bio,
      bannerUrl: r.banner_url,
      favoriteGame: presentGame(favoriteGame),
      stats: {
        gamesPlayed: stats.games_played, totalPlays: stats.total_plays, favorites: stats.favorites,
        friends: stats.friends, followers: stats.followers, following: stats.following, reviews: stats.reviews,
      },
      achievements: achievementsFor(stats, r.email_verified),
      badges,
      favorites: favorites.map((g) => presentGame(g)),
      recentlyPlayed: recent.map((g) => presentGame(g)),
      friends: friends.map((f) => publicUser(f)),
      activity: activity.map((a) => ({ kind: a.kind, at: a.at, game: { slug: a.slug, title: a.title, thumbnailUrl: a.thumbnail_url }, rating: a.rating })),
    },
  });
}));

module.exports = router;
