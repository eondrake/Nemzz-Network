'use strict';
/**
 * Home page features (signed-in players):
 *   GET  /api/home/hub      daily reward streak, spin, quests (progress is worked out from real activity)
 *   POST /api/home/claim    claim today's login reward (streak of 7 days, then it starts again)
 *   POST /api/home/spin     spin the prize wheel once a day (prize picked on the server)
 *   POST /api/home/quests/:key/claim   claim a finished quest
 *   GET  /api/home/live     friends online and what they play, games being played right now
 * Days follow UTC midnight.
 */
const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../auth');
const { ah, bad, notFound, rateLimit } = require('../util');
const economy = require('../economy');
const presence = require('../presence');
const { presentGame, GAME_SELECT } = require('../games-util');
const { USER_COLS, publicUser } = require('../social');

const router = express.Router();
const STREAK = [10, 15, 20, 25, 30, 40, 75];
const WHEEL = [ // [prize, weight]
  [5, 30], [10, 25], [15, 18], [25, 12], [50, 8], [100, 5], [250, 2],
];
const QUESTS = [
  { key: 'play3', title: 'Play 3 different games', icon: 'gamepad-2', target: 3, reward: 20, link: '/games' },
  { key: 'online15', title: 'Be online for 15 minutes', icon: 'clock', target: 3, reward: 15, unit: 'min', mult: 5, link: null },
  { key: 'chat', title: 'Send a message to a friend', icon: 'message-circle', target: 1, reward: 10, link: '/messages' },
  { key: 'review', title: 'Rate or review a game', icon: 'star', target: 1, reward: 15, link: '/games' },
  { key: 'build', title: 'Build something in Nemzz Studio', icon: 'hammer', target: 1, reward: 20, link: '/studio' },
];
const ALL_DONE = 30;
const todayUTC = () => new Date().toISOString().slice(0, 10);
const yesterdayUTC = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const dstr = (d) => (d ? (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10)) : null);

async function questProgress(userId) {
  const r = await db.one(`
    SELECT (SELECT COUNT(*) FROM recently_played WHERE user_id = $1 AND last_played_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS play3,
           (SELECT COUNT(*) FROM nb_transactions WHERE user_id = $1 AND kind = 'online' AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS online15,
           (SELECT COUNT(*) FROM messages WHERE sender_id = $1 AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS chat,
           (SELECT COUNT(*) FROM game_reviews WHERE user_id = $1 AND updated_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS review,
           (SELECT COUNT(*) FROM studio_projects WHERE owner_id = $1 AND updated_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS build`, [userId]);
  const claims = await db.many('SELECT quest FROM quest_claims WHERE user_id = $1 AND day = $2', [userId, todayUTC()]);
  const claimed = new Set(claims.map((c) => c.quest));
  const quests = QUESTS.map((q) => {
    const n = Math.min(q.target, Number(r[q.key]) || 0);
    return { key: q.key, title: q.title, icon: q.icon, link: q.link, target: q.target, progress: n, reward: q.reward, unit: q.unit || null, mult: q.mult || 1, done: n >= q.target, claimed: claimed.has(q.key) };
  });
  const allClaimed = quests.every((q) => q.claimed);
  return { quests, bonus: { reward: ALL_DONE, ready: allClaimed && !claimed.has('alldone'), claimed: claimed.has('alldone') } };
}

async function hub(userId) {
  const d = await db.one('SELECT streak, last_claim, last_spin FROM daily_rewards WHERE user_id = $1', [userId]);
  const today = todayUTC(); const last = dstr(d && d.last_claim);
  const claimedToday = last === today;
  const alive = last === today || last === yesterdayUTC();
  const streak = alive ? (d.streak || 0) : 0;
  const nextDay = claimedToday ? streak : streak + 1; // the day number you can claim next (1-based)
  const q = await questProgress(userId);
  const bal = await db.one('SELECT neblock FROM users WHERE id = $1', [userId]);
  return {
    today, balance: Number(bal ? bal.neblock : 0),
    daily: { streak, claimedToday, nextDay, rewards: STREAK, nextReward: STREAK[(nextDay - 1) % STREAK.length] },
    spin: { available: dstr(d && d.last_spin) !== today, prizes: WHEEL.map((w) => w[0]) },
    ...q,
    resetsAt: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1)).toISOString(),
  };
}

router.get('/home/hub', requireAuth, ah(async (req, res) => { res.json(await hub(req.user.id)); }));

router.post('/home/claim', requireAuth, rateLimit({ name: 'homeclaim', max: 20, windowMs: 60_000 }), ah(async (req, res) => {
  const today = todayUTC();
  const out = await db.tx(async (c) => {
    await c.query('INSERT INTO daily_rewards (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [req.user.id]);
    const d = (await c.query('SELECT streak, last_claim FROM daily_rewards WHERE user_id = $1 FOR UPDATE', [req.user.id])).rows[0];
    const last = dstr(d.last_claim);
    if (last === today) throw bad('You already claimed today’s reward. Come back tomorrow!');
    const streak = last === yesterdayUTC() ? d.streak + 1 : 1;
    const amount = STREAK[(streak - 1) % STREAK.length];
    await c.query('UPDATE daily_rewards SET streak = $2, last_claim = $3 WHERE user_id = $1', [req.user.id, streak, today]);
    const b = (await c.query('UPDATE users SET neblock = neblock + $2 WHERE id = $1 RETURNING neblock', [req.user.id, amount])).rows[0];
    await economy.addTx(c, req.user.id, amount, 'daily', `Daily reward · day ${streak}`);
    c.afterCommit = c.afterCommit || []; c.afterCommit.push(() => economy.pushBalance(req.user.id));
    return { amount, streak, balance: Number(b.neblock) };
  });
  res.json(out);
}));

router.post('/home/spin', requireAuth, rateLimit({ name: 'homespin', max: 20, windowMs: 60_000 }), ah(async (req, res) => {
  const today = todayUTC();
  const total = WHEEL.reduce((s, w) => s + w[1], 0);
  let roll = crypto.randomInt(total); let index = 0;
  for (let i = 0; i < WHEEL.length; i++) { if (roll < WHEEL[i][1]) { index = i; break; } roll -= WHEEL[i][1]; }
  const prize = WHEEL[index][0];
  const out = await db.tx(async (c) => {
    await c.query('INSERT INTO daily_rewards (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [req.user.id]);
    const d = (await c.query('SELECT last_spin FROM daily_rewards WHERE user_id = $1 FOR UPDATE', [req.user.id])).rows[0];
    if (dstr(d.last_spin) === today) throw bad('You already spun the wheel today. It comes back at midnight (UTC).');
    await c.query('UPDATE daily_rewards SET last_spin = $2 WHERE user_id = $1', [req.user.id, today]);
    const b = (await c.query('UPDATE users SET neblock = neblock + $2 WHERE id = $1 RETURNING neblock', [req.user.id, prize])).rows[0];
    await economy.addTx(c, req.user.id, prize, 'spin', 'Daily spin');
    c.afterCommit = c.afterCommit || []; c.afterCommit.push(() => economy.pushBalance(req.user.id));
    return { index, prize, balance: Number(b.neblock) };
  });
  res.json(out);
}));

router.post('/home/quests/:key/claim', requireAuth, rateLimit({ name: 'questclaim', max: 30, windowMs: 60_000 }), ah(async (req, res) => {
  const key = String(req.params.key);
  const today = todayUTC();
  const { quests, bonus } = await questProgress(req.user.id);
  let reward;
  if (key === 'alldone') { if (!bonus.ready) throw bad(bonus.claimed ? 'You already claimed the bonus today.' : 'Claim all of today’s quests first.'); reward = ALL_DONE; }
  else {
    const q = quests.find((x) => x.key === key); if (!q) throw notFound('Quest not found.');
    if (q.claimed) throw bad('You already claimed this quest today.');
    if (!q.done) throw bad('This quest is not finished yet.');
    reward = q.reward;
  }
  const out = await db.tx(async (c) => {
    const ins = await c.query('INSERT INTO quest_claims (user_id, day, quest, reward) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING quest', [req.user.id, today, key, reward]);
    if (!ins.rows.length) throw bad('You already claimed this quest today.');
    const b = (await c.query('UPDATE users SET neblock = neblock + $2 WHERE id = $1 RETURNING neblock', [req.user.id, reward])).rows[0];
    await economy.addTx(c, req.user.id, reward, 'quest', key === 'alldone' ? 'All daily quests done' : `Quest: ${QUESTS.find((q) => q.key === key).title}`);
    c.afterCommit = c.afterCommit || []; c.afterCommit.push(() => economy.pushBalance(req.user.id));
    return { reward, balance: Number(b.neblock) };
  });
  res.json(out);
}));

router.get('/home/live', rateLimit({ name: 'homelive', max: 60, windowMs: 60_000 }), ah(async (req, res) => {
  // games being played right now (real presence counts)
  const counts = presence.playingCounts();
  const ids = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([id]) => id);
  const live = ids.length ? await db.many(`${GAME_SELECT} WHERE g.enabled AND g.id = ANY($1::bigint[])`, [ids]) : [];
  const liveGames = live.map((g) => ({ ...presentGame(g), liveNow: counts.get(g.id) || 0 })).sort((a, b) => b.liveNow - a.liveNow);
  let friends = [];
  if (req.user) {
    const rows = await db.many(`
      SELECT ${USER_COLS()}, p.show_online
        FROM friendships f
        JOIN users u ON u.id = CASE WHEN f.user_a = $1 THEN f.user_b ELSE f.user_a END
        JOIN profiles p ON p.user_id = u.id
       WHERE (f.user_a = $1 OR f.user_b = $1) AND u.status = 'active'`, [req.user.id]);
    const on = rows.map((r) => ({ r, st: presence.visibleStatus(r.id) })).filter((x) => x.st.online);
    const gids = on.map((x) => x.st.playing).filter(Boolean);
    const games = gids.length ? await db.many('SELECT id, slug, title, thumbnail_url FROM games WHERE id = ANY($1::bigint[])', [gids]) : [];
    const gmap = new Map(games.map((g) => [Number(g.id), g]));
    const uids = on.map((x) => x.r.id);
    const rooms = uids.length ? await db.many(`
      SELECT m.user_id, r.code, r.name, r.capacity, (SELECT COUNT(*) FROM game_room_members x WHERE x.room_id = r.id) AS players
        FROM game_room_members m JOIN game_rooms r ON r.id = m.room_id
       WHERE m.user_id = ANY($1::bigint[]) AND r.status <> 'closed' AND NOT r.is_private`, [uids]) : [];
    const rmap = new Map(rooms.map((r) => [Number(r.user_id), r]));
    friends = on.map(({ r, st }) => {
      const g = st.playing ? gmap.get(Number(st.playing)) : null; const room = rmap.get(Number(r.id));
      return { ...publicUser(r),
        playing: g ? { slug: g.slug, title: g.title, thumbnailUrl: g.thumbnail_url } : null,
        room: room ? { code: room.code, name: room.name, players: Number(room.players), capacity: room.capacity } : null };
    }).sort((a, b) => (b.playing ? 1 : 0) - (a.playing ? 1 : 0));
  }
  res.json({ liveGames, friends, onlinePlayers: presence.onlineCount() });
}));

module.exports = router;
