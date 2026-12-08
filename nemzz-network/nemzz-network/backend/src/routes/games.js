'use strict';
const express = require('express');
const db = require('../db');
const presence = require('../presence');
const { requireAuth, isStaff } = require('../auth');
const { ah, bad, notFound, int, str, rateLimit } = require('../util');
const { GAME_SELECT, presentGame } = require('../games-util');
const { publicUser, USER_COLS } = require('../social');
const { maskProfanity } = require('../moderation');

const router = express.Router();

async function favoriteSet(userId) {
  if (!userId) return new Set();
  const rows = await db.many('SELECT game_id FROM favorites WHERE user_id = $1', [userId]);
  return new Set(rows.map((r) => r.game_id));
}
const withFav = (rows, favs) => rows.map((r) => ({ ...presentGame(r), isFavorite: favs.has(r.id) }));

async function ensureGameChatRoom(game) {
  const slug = ('game-' + game.slug).slice(0, 40).replace(/-+$/, '');
  await db.query(
    `INSERT INTO chat_rooms (slug, name, description, game_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING`, [slug, game.title.slice(0, 60), `Chat about ${game.title}`.slice(0, 200), game.id]);
  return db.one('SELECT slug FROM chat_rooms WHERE game_id = $1', [game.id]);
}

// ---------- categories ----------
router.get('/categories', ah(async (_req, res) => {
  const rows = await db.many(`
    SELECT c.*, (SELECT COUNT(*) FROM games g WHERE g.category_id = c.id AND g.enabled) AS game_count
      FROM categories c ORDER BY c.sort_order, c.name`);
  res.json({ categories: rows.map((c) => ({ id: c.id, slug: c.slug, name: c.name, icon: c.icon, gameCount: c.game_count })) });
}));

// ---------- browse / search ----------
router.get('/', rateLimit({ name: 'games', max: 120, windowMs: 60_000 }), ah(async (req, res) => {
  const where = ['g.enabled']; const vals = [];
  const q = str(req.query.q, { name: 'Search', max: 60 });
  if (q) {
    vals.push('%' + q.toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c) + '%');
    where.push(`(LOWER(g.title) LIKE $${vals.length} OR LOWER(g.short_description) LIKE $${vals.length})`);
  }
  if (req.query.category) {
    vals.push(String(req.query.category).slice(0, 40));
    where.push(`c.slug = $${vals.length}`);
  }
  if (req.query.multiplayer === '1') where.push('g.supports_multiplayer');
  if (req.query.featured === '1') where.push('g.featured');
  const sorts = {
    popular: 'g.play_count DESC, g.created_at DESC',
    newest: 'g.created_at DESC',
    az: 'LOWER(g.title) ASC',
    rating: 'avg_rating DESC NULLS LAST, review_count DESC',
  };
  const order = sorts[req.query.sort] || sorts.popular;
  const limit = int(req.query.limit, { min: 1, max: 60 }) || 30;
  const offset = int(req.query.offset, { min: 0, max: 100000 }) || 0;
  vals.push(limit + 1, offset);
  const rows = await db.many(
    `${GAME_SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT $${vals.length - 1} OFFSET $${vals.length}`, vals);
  const favs = await favoriteSet(req.user?.id);
  res.json({ games: withFav(rows.slice(0, limit), favs), hasMore: rows.length > limit });
}));

// ---------- home dashboard ----------
router.get('/home', ah(async (req, res) => {
  const me = req.user ? req.user.id : null;
  const [featured, trending, popular, recent, multiplayer] = await Promise.all([
    db.many(`${GAME_SELECT} WHERE g.enabled AND g.featured ORDER BY g.updated_at DESC LIMIT 8`),
    db.many(`${GAME_SELECT}
      JOIN (SELECT game_id, COUNT(*) AS n FROM recently_played
             WHERE last_played_at > NOW() - INTERVAL '7 days' GROUP BY game_id) t ON t.game_id = g.id
      WHERE g.enabled ORDER BY t.n DESC, g.play_count DESC LIMIT 12`),
    db.many(`${GAME_SELECT} WHERE g.enabled AND g.play_count > 0 ORDER BY g.play_count DESC LIMIT 12`),
    db.many(`${GAME_SELECT} WHERE g.enabled ORDER BY g.created_at DESC LIMIT 12`),
    db.many(`${GAME_SELECT} WHERE g.enabled AND g.supports_multiplayer ORDER BY g.play_count DESC LIMIT 12`),
  ]);

  // Daily featured game: rotates once per UTC day through featured games (or all games if none are featured).
  const pool = featured.length ? featured : recent;
  const day = Math.floor(Date.now() / 86_400_000);
  const daily = pool.length ? [...pool].sort((a, b) => a.id - b.id)[day % pool.length] : null;

  let continuePlaying = []; let recommended = [];
  if (me) {
    continuePlaying = await db.many(`${GAME_SELECT}
      JOIN recently_played rp ON rp.game_id = g.id AND rp.user_id = $1
      WHERE g.enabled ORDER BY rp.last_played_at DESC LIMIT 8`, [me]);
    recommended = await db.many(`${GAME_SELECT}
      WHERE g.enabled
        AND NOT EXISTS (SELECT 1 FROM recently_played rp WHERE rp.user_id = $1 AND rp.game_id = g.id)
        AND (g.category_id IN (
              SELECT g2.category_id FROM games g2
               WHERE g2.id IN (SELECT game_id FROM favorites WHERE user_id = $1
                               UNION SELECT game_id FROM recently_played WHERE user_id = $1))
             OR NOT EXISTS (SELECT 1 FROM recently_played WHERE user_id = $1))
      ORDER BY g.play_count DESC, g.created_at DESC LIMIT 12`, [me]);
  }

  const [announcements, reviews, counts] = await Promise.all([
    db.many('SELECT id, title, body, created_at FROM announcements WHERE active ORDER BY created_at DESC LIMIT 3'),
    db.many(`
      SELECT gr.rating, gr.body, gr.updated_at, g.slug, g.title, ${USER_COLS()}
        FROM game_reviews gr
        JOIN games g ON g.id = gr.game_id AND g.enabled
        JOIN users u ON u.id = gr.user_id AND u.status = 'active'
        JOIN profiles p ON p.user_id = u.id AND p.profile_visibility = 'public'
       ORDER BY gr.updated_at DESC LIMIT 6`),
    db.one(`SELECT (SELECT COUNT(*) FROM users WHERE status = 'active') AS members,
                   (SELECT COUNT(*) FROM games WHERE enabled) AS games`),
  ]);

  const favs = await favoriteSet(me);
  res.json({
    featured: withFav(featured, favs),
    daily: daily ? { ...presentGame(daily), isFavorite: favs.has(daily.id) } : null,
    trending: withFav(trending, favs),
    popular: withFav(popular, favs),
    recent: withFav(recent, favs),
    multiplayer: withFav(multiplayer, favs),
    continuePlaying: withFav(continuePlaying, favs),
    recommended: withFav(recommended, favs),
    announcements: announcements.map((a) => ({ id: a.id, title: a.title, body: a.body, createdAt: a.created_at })),
    community: {
      onlinePlayers: presence.onlineCount(),
      members: counts.members,
      games: counts.games,
      recentReviews: reviews.map((r) => ({
        user: publicUser(r), rating: r.rating, body: r.body, at: r.updated_at, game: { slug: r.slug, title: r.title },
      })),
    },
  });
}));

// ---------- my lists ----------
router.get('/lists/favorites', requireAuth, ah(async (req, res) => {
  const rows = await db.many(`${GAME_SELECT} JOIN favorites f ON f.game_id = g.id AND f.user_id = $1
    WHERE g.enabled ORDER BY f.created_at DESC`, [req.user.id]);
  res.json({ games: rows.map((r) => ({ ...presentGame(r), isFavorite: true })) });
}));

router.get('/lists/recent', requireAuth, ah(async (req, res) => {
  const rows = await db.many(`${GAME_SELECT} JOIN recently_played rp ON rp.game_id = g.id AND rp.user_id = $1
    WHERE g.enabled ORDER BY rp.last_played_at DESC LIMIT 50`, [req.user.id]);
  const favs = await favoriteSet(req.user.id);
  res.json({ games: withFav(rows, favs) });
}));

// ---------- game detail ----------
router.get('/:slug', ah(async (req, res) => {
  const slug = String(req.params.slug || '').slice(0, 80);
  const g = await db.one(`${GAME_SELECT} WHERE g.slug = $1`, [slug]);
  const isOwner = req.user && g && g.created_by === req.user.id;
  if (!g || (!g.enabled && !isStaff(req.user) && !isOwner)) throw notFound('Game not found.');
  const me = req.user ? req.user.id : null;

  const [related, updates, dist, myReview, fav, openRooms] = await Promise.all([
    db.many(`${GAME_SELECT} WHERE g.enabled AND g.id <> $1 AND g.category_id IS NOT DISTINCT FROM $2
              ORDER BY g.play_count DESC LIMIT 8`, [g.id, g.category_id]),
    db.many('SELECT id, title, body, created_at FROM game_updates WHERE game_id = $1 ORDER BY created_at DESC LIMIT 10', [g.id]),
    db.many('SELECT rating, COUNT(*) AS n FROM game_reviews WHERE game_id = $1 GROUP BY rating', [g.id]),
    me ? db.one('SELECT rating, body, updated_at FROM game_reviews WHERE game_id = $1 AND user_id = $2', [g.id, me]) : null,
    me ? db.one('SELECT 1 AS x FROM favorites WHERE game_id = $1 AND user_id = $2', [g.id, me]) : null,
    g.supports_multiplayer
      ? db.one("SELECT COUNT(*) AS n FROM game_rooms WHERE game_id = $1 AND status <> 'closed' AND NOT is_private", [g.id])
      : { n: 0 },
  ]);
  const room = g.enabled ? await ensureGameChatRoom(g) : null;
  const favs = await favoriteSet(me);
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  dist.forEach((d) => { distribution[d.rating] = d.n; });
  res.json({
    game: { ...presentGame(g, { full: true }), isFavorite: !!fav },
    related: withFav(related, favs),
    updates: updates.map((u) => ({ id: u.id, title: u.title, body: u.body, createdAt: u.created_at })),
    ratings: { distribution, mine: myReview ? { rating: myReview.rating, body: myReview.body, updatedAt: myReview.updated_at } : null },
    chatRoom: room ? room.slug : null,
    openRooms: openRooms.n,
  });
}));

// ---------- play tracking ----------
router.post('/:id/play', rateLimit({ name: 'play', max: 60, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const g = await db.one('SELECT id FROM games WHERE id = $1 AND enabled', [id]);
  if (!g) throw notFound('Game not found.');
  if (!req.user) return res.json({ ok: true, tracked: false });
  const prev = await db.one('SELECT last_played_at FROM recently_played WHERE user_id = $1 AND game_id = $2', [req.user.id, id]);
  const countIt = !prev || Date.now() - new Date(prev.last_played_at).getTime() > 30 * 60_000;
  await db.query(`
    INSERT INTO recently_played (user_id, game_id) VALUES ($1, $2)
    ON CONFLICT (user_id, game_id) DO UPDATE
      SET last_played_at = NOW(),
          play_count = recently_played.play_count + CASE WHEN $3 THEN 1 ELSE 0 END`, [req.user.id, id, countIt]);
  if (countIt) await db.query('UPDATE games SET play_count = play_count + 1 WHERE id = $1', [id]);
  res.json({ ok: true, tracked: true });
}));

// ---------- favorites ----------
router.post('/:id/favorite', requireAuth, rateLimit({ name: 'fav', max: 120, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const g = await db.one('SELECT id FROM games WHERE id = $1 AND enabled', [id]);
  if (!g) throw notFound('Game not found.');
  await db.query('INSERT INTO favorites (user_id, game_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.user.id, id]);
  res.json({ ok: true, isFavorite: true });
}));

router.delete('/:id/favorite', requireAuth, ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  await db.query('DELETE FROM favorites WHERE user_id = $1 AND game_id = $2', [req.user.id, id]);
  res.json({ ok: true, isFavorite: false });
}));

// ---------- reviews ----------
router.get('/:id/reviews', ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const offset = int(req.query.offset, { min: 0, max: 100000 }) || 0;
  const me = req.user ? req.user.id : null;
  const rows = await db.many(`
    SELECT gr.rating, gr.body, gr.created_at, gr.updated_at, ${USER_COLS()}
      FROM game_reviews gr JOIN users u ON u.id = gr.user_id AND u.status = 'active' JOIN profiles p ON p.user_id = u.id
     WHERE gr.game_id = $1
       AND ($2::bigint IS NULL OR NOT EXISTS (SELECT 1 FROM blocked_users b WHERE b.blocker_id = $2 AND b.blocked_id = u.id))
     ORDER BY gr.updated_at DESC LIMIT 21 OFFSET $3`, [id, me, offset]);
  res.json({
    reviews: rows.slice(0, 20).map((r) => ({ user: publicUser(r), rating: r.rating, body: r.body, createdAt: r.created_at, updatedAt: r.updated_at })),
    hasMore: rows.length > 20,
  });
}));

router.put('/:id/review', requireAuth, rateLimit({ name: 'review', max: 20, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const rating = int(req.body.rating, { name: 'Rating', min: 1, max: 5, required: true });
  const body = maskProfanity(str(req.body.body, { name: 'Review', max: 1000 }) || '');
  const played = await db.one('SELECT 1 AS x FROM recently_played WHERE user_id = $1 AND game_id = $2', [req.user.id, id]);
  if (!played) throw bad('Play the game at least once before reviewing it.');
  await db.query(`
    INSERT INTO game_reviews (user_id, game_id, rating, body) VALUES ($1, $2, $3, $4)
    ON CONFLICT (user_id, game_id) DO UPDATE SET rating = EXCLUDED.rating, body = EXCLUDED.body, updated_at = NOW()`,
  [req.user.id, id, rating, body]);
  res.json({ ok: true });
}));

router.delete('/:id/review', requireAuth, ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  await db.query('DELETE FROM game_reviews WHERE user_id = $1 AND game_id = $2', [req.user.id, id]);
  res.json({ ok: true });
}));

module.exports = { router, ensureGameChatRoom };
