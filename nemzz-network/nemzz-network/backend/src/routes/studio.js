'use strict';
/**
 * Nemzz Studio: save 3D game projects, publish them as playable games, and store per-player game saves.
 * Project data is a JSON tree of instances (parts, scripts, GUI) for 3D games ("nemzz-studio"), or scenes, objects
 * and event sheets for 2D games ("nemzz-2d"). Scripts and events never run on the server;
 * they run in the player's browser inside a sandboxed frame.
 */
const express = require('express');
const db = require('../db');
const config = require('../config');
const { requireAuth, isStaff } = require('../auth');
const { ah, bad, notFound, forbidden, int, str, rateLimit } = require('../util');
const { GAME_SELECT, presentGame, gameFields } = require('../games-util');
const { ensureGameChatRoom } = require('./games');

const router = express.Router();
const MAX_BYTES = 2_500_000;
const MAX_NODES = 20_000;
const MAX_PROJECTS = 50;

function countNodes(node, depth = 0) {
  if (!node || typeof node !== 'object') return 0;
  if (depth > 80) throw bad('Your game tree is nested too deeply.');
  let n = 1;
  if (Array.isArray(node.k)) for (const k of node.k) n += countNodes(k, depth + 1);
  return n;
}
/** Checks the shape and size of a project's data. Returns the JSON text to store. */
function countEvents(list, depth = 0) {
  if (!Array.isArray(list)) return 0;
  if (depth > 30) throw bad('Your events are nested too deeply.');
  let n = 0; for (const e of list) { n++; if (e && typeof e === 'object') n += countEvents(e.subs, depth + 1) + countEvents(e.events, depth + 1); }
  return n;
}
function check2D(data) {
  if (!Array.isArray(data.scenes) || !data.scenes.length || data.scenes.length > 100 || !Array.isArray(data.objects) || data.objects.length > 1000) throw bad('This 2D game is missing its scenes or objects.');
  const text = JSON.stringify(data);
  if (text.length > MAX_BYTES) throw bad(`This game is too big to save (${(text.length / 1e6).toFixed(1)} MB, max 2.5 MB). Use smaller pictures or fewer objects.`);
  let n = 0;
  for (const s of data.scenes) { if (!s || typeof s !== 'object' || typeof s.name !== 'string') throw bad('A scene has no name.'); n += (Array.isArray(s.instances) ? s.instances.length : 0) + countEvents(s.events); }
  if (n > MAX_NODES) throw bad(`This game has too many objects and events (${n}, max ${MAX_NODES}).`);
  return text;
}
function checkData(data) {
  if (data && typeof data === 'object' && data.format === 'nemzz-2d') return check2D(data);
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.format !== 'nemzz-studio' || typeof data.services !== 'object' || !data.services) {
    throw bad('Project data is not a Nemzz Studio game.');
  }
  const text = JSON.stringify(data);
  if (text.length > MAX_BYTES) throw bad(`This game is too big to save (${(text.length / 1e6).toFixed(1)} MB, max 2.5 MB). Remove some parts or scripts.`);
  let nodes = 0;
  for (const s of Object.values(data.services)) nodes += countNodes(s);
  if (nodes > MAX_NODES) throw bad(`This game has too many objects (${nodes}, max ${MAX_NODES}).`);
  return text;
}
const presentProject = (r, withData) => ({
  id: r.id, title: r.title, kind: (r.format || (r.data && r.data.format)) === 'nemzz-2d' ? '2d' : '3d', thumbnailUrl: r.thumbnail_url, gameId: r.game_id, gameSlug: r.game_slug || null,
  createdAt: r.created_at, updatedAt: r.updated_at, ...(withData ? { data: r.data } : {}),
});
async function loadOwn(req) {
  const id = int(req.params.id, { required: true, min: 1 });
  const p = await db.one('SELECT sp.*, g.slug AS game_slug FROM studio_projects sp LEFT JOIN games g ON g.id = sp.game_id WHERE sp.id = $1', [id]);
  if (!p) throw notFound('Project not found.');
  if (p.owner_id !== req.user.id && req.user.role !== 'admin') throw forbidden('This project belongs to someone else.');
  return p;
}
// Studio projects can be large, so this router parses JSON bodies itself (up to 3 MB).
router.use(express.json({ limit: '3mb' }));

// ---------- projects ----------
router.get('/projects', requireAuth, ah(async (req, res) => {
  const rows = await db.many(`SELECT sp.id, sp.title, sp.data->>'format' AS format, sp.thumbnail_url, sp.game_id, sp.created_at, sp.updated_at, g.slug AS game_slug
    FROM studio_projects sp LEFT JOIN games g ON g.id = sp.game_id WHERE sp.owner_id = $1 ORDER BY sp.updated_at DESC`, [req.user.id]);
  res.json({ projects: rows.map((r) => presentProject(r)) });
}));

router.post('/projects', requireAuth, rateLimit({ name: 'studio-new', max: 30, windowMs: 3_600_000 }), ah(async (req, res) => {
  const title = str(req.body.title, { name: 'Title', required: true, max: 100 });
  const text = checkData(req.body.data);
  const { n } = await db.one('SELECT COUNT(*)::int AS n FROM studio_projects WHERE owner_id = $1', [req.user.id]);
  if (n >= MAX_PROJECTS) throw bad(`You can have up to ${MAX_PROJECTS} Studio projects. Delete one to make room.`);
  const row = await db.one('INSERT INTO studio_projects (owner_id, title, data) VALUES ($1, $2, $3::jsonb) RETURNING *', [req.user.id, title, text]);
  res.status(201).json({ project: presentProject(row, true) });
}));

router.get('/projects/:id', requireAuth, ah(async (req, res) => {
  res.json({ project: presentProject(await loadOwn(req), true) });
}));

router.put('/projects/:id', requireAuth, rateLimit({ name: 'studio-save', max: 240, windowMs: 3_600_000 }), ah(async (req, res) => {
  const p = await loadOwn(req);
  const sets = []; const vals = [];
  if (req.body.title !== undefined) { vals.push(str(req.body.title, { name: 'Title', required: true, max: 100 })); sets.push(`title = $${vals.length}`); }
  if (req.body.data !== undefined) { vals.push(checkData(req.body.data)); sets.push(`data = $${vals.length}::jsonb`); }
  if (req.body.thumbnailUrl !== undefined) {
    const t = req.body.thumbnailUrl === null ? null : str(req.body.thumbnailUrl, { name: 'Thumbnail', max: 500 });
    if (t && !/^(https:\/\/|\/api\/media\/\d+$)/.test(t)) throw bad('Thumbnail must be an uploaded image.');
    vals.push(t); sets.push(`thumbnail_url = $${vals.length}`);
  }
  if (!sets.length) throw bad('Nothing to save.');
  vals.push(p.id);
  const row = await db.one(`UPDATE studio_projects SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${vals.length} RETURNING *`, vals);
  res.json({ project: presentProject(Object.assign(row, { game_slug: p.game_slug })) });
}));

router.delete('/projects/:id', requireAuth, ah(async (req, res) => {
  const p = await loadOwn(req);
  await db.query('DELETE FROM studio_projects WHERE id = $1', [p.id]);
  res.json({ ok: true, gameKept: !!p.game_id });
}));

// Publish (or update) the project as a playable game on Nemzz Network.
router.post('/projects/:id/publish', requireAuth, rateLimit({ name: 'studio-publish', max: 30, windowMs: 3_600_000 }), ah(async (req, res) => {
  const p = await loadOwn(req);
  if (req.body.confirmRights !== true) throw bad('Please confirm you made this game or have permission to publish it.');
  const text = checkData(p.data);
  const body = Object.assign({}, req.body); delete body.gameUrl; delete body.featured; delete body.enabled;
  let existing = p.game_id ? await db.one('SELECT * FROM games WHERE id = $1', [p.game_id]) : null;
  if (existing && existing.created_by !== req.user.id && req.user.role !== 'admin') existing = null;
  let row;
  try {
    if (existing) {
      const f = gameFields(body, true);
      Object.assign(f, { studio_data: text, engine: 'studio' });
      const cols = Object.keys(f); const vals = Object.values(f); vals.push(existing.id);
      row = await db.one(`UPDATE games SET ${cols.map((c, i) => `${c} = $${i + 1}${c === 'studio_data' ? '::jsonb' : ''}`).join(', ')}, updated_at = NOW() WHERE id = $${vals.length} RETURNING *`, vals);
    } else {
      if (!body.title) body.title = p.title;
      const f = gameFields(Object.assign({}, body, { gameUrl: undefined }), true);
      if (!f.title) f.title = str(p.title, { name: 'Title', required: true, max: 100 });
      if (!f.slug) f.slug = require('../util').slugify(f.title);
      if (!/^[a-z0-9-]{2,80}$/.test(f.slug)) throw bad('Choose a title with at least 2 letters or numbers.');
      const live = config.autoApproveGames || isStaff(req.user);
      Object.assign(f, { engine: 'studio', studio_data: text, game_url: null, created_by: req.user.id, enabled: live, review_status: live ? 'approved' : 'pending', submitted_at: new Date() });
      const cols = Object.keys(f);
      row = await db.one(`INSERT INTO games (${cols.join(', ')}) VALUES (${cols.map((c, i) => '$' + (i + 1) + (c === 'studio_data' ? '::jsonb' : '')).join(', ')}) RETURNING *`, Object.values(f));
      await db.query('UPDATE studio_projects SET game_id = $1, updated_at = NOW() WHERE id = $2', [row.id, p.id]);
    }
  } catch (err) {
    if (err.code === '23505') throw bad('Another game already uses that name. Pick a different title.');
    if (err.code === '23503') throw bad('That category does not exist.');
    throw err;
  }
  if (row.enabled) await ensureGameChatRoom(row);
  if (!row.supports_multiplayer || row.max_players < 2) {
    await db.query("UPDATE game_rooms SET status = 'closed', closed_at = NOW() WHERE game_id = $1 AND status <> 'closed'", [row.id]);
  }
  const full = await db.one(`${GAME_SELECT} WHERE g.id = $1`, [row.id]);
  res.json({ game: presentGame(full, { full: true }), updated: !!existing });
}));

// ---------- playing ----------
router.get('/games/:id/data', ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const g = await db.one("SELECT id, enabled, created_by, studio_data FROM games WHERE id = $1 AND engine = 'studio'", [id]);
  const mine = g && req.user && (g.created_by === req.user.id || isStaff(req.user));
  if (!g || (!g.enabled && !mine)) throw notFound('Game not found.');
  res.set('Cache-Control', 'no-store');
  res.json({ data: g.studio_data });
}));

// ---------- per-player save data (DataStoreService) ----------
const key60 = (v, name) => { const s = str(v, { name, required: true, max: 60 }); return s; };
async function studioGame(id) {
  const g = await db.one("SELECT id FROM games WHERE id = $1 AND engine = 'studio'", [id]);
  if (!g) throw notFound('Game not found.');
  return g;
}
router.get('/saves/:gameId', requireAuth, rateLimit({ name: 'ds-get', max: 600, windowMs: 3_600_000 }), ah(async (req, res) => {
  const g = await studioGame(int(req.params.gameId, { required: true, min: 1 }));
  const row = await db.one('SELECT value FROM studio_saves WHERE game_id = $1 AND user_id = $2 AND store = $3 AND key = $4',
    [g.id, req.user.id, key60(req.query.store, 'Store'), key60(req.query.key, 'Key')]);
  res.json({ value: row ? row.value : null });
}));
router.put('/saves/:gameId', requireAuth, rateLimit({ name: 'ds-set', max: 600, windowMs: 3_600_000 }), ah(async (req, res) => {
  const g = await studioGame(int(req.params.gameId, { required: true, min: 1 }));
  const store = key60(req.body.store, 'Store'), key = key60(req.body.key, 'Key');
  const text = JSON.stringify(req.body.value === undefined ? null : req.body.value);
  if (text.length > 32_000) throw bad('That save is too big (max 32 KB per key).');
  const { n } = await db.one('SELECT COUNT(*)::int AS n FROM studio_saves WHERE game_id = $1 AND user_id = $2', [g.id, req.user.id]);
  const exists = await db.one('SELECT 1 FROM studio_saves WHERE game_id = $1 AND user_id = $2 AND store = $3 AND key = $4', [g.id, req.user.id, store, key]);
  if (!exists && n >= 100) throw bad('This game already saved 100 keys for you (the limit).');
  await db.query(`INSERT INTO studio_saves (game_id, user_id, store, key, value) VALUES ($1, $2, $3, $4, $5::jsonb)
    ON CONFLICT (game_id, user_id, store, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [g.id, req.user.id, store, key, text]);
  res.json({ ok: true });
}));
router.delete('/saves/:gameId', requireAuth, ah(async (req, res) => {
  const g = await studioGame(int(req.params.gameId, { required: true, min: 1 }));
  const row = await db.one('DELETE FROM studio_saves WHERE game_id = $1 AND user_id = $2 AND store = $3 AND key = $4 RETURNING value',
    [g.id, req.user.id, key60(req.query.store, 'Store'), key60(req.query.key, 'Key')]);
  res.json({ value: row ? row.value : null });
}));

module.exports = router;
