'use strict';
/**
 * Avatars and the catalog.
 *  - Every player has an avatar: body colors, a face, a shirt, a t-shirt, pants and up to 4 hats/accessories.
 *  - Anyone can create UGC clothing (shirt, t-shirt, pants) from an uploaded image. Items are free.
 *  - Anyone can create hats/accessories built from parts in Nemzz Studio (data = {attach, parts}).
 *  - Admins can also create preset hats/accessories and Limited items (free, but only `stock` copies exist).
 */
const express = require('express');
const db = require('../db');
const { requireAuth, isStaff } = require('../auth');
const { ah, bad, notFound, forbidden, int, str, bool, rateLimit } = require('../util');
const economy = require('../economy');

const router = express.Router();
const BODY_SLOTS = ['head', 'torso', 'leftArm', 'rightArm', 'leftLeg', 'rightLeg'];
const TYPES = ['shirt', 'tshirt', 'pants', 'hat', 'accessory', 'face', ...BODY_SLOTS];
const UGC_TYPES = ['shirt', 'tshirt', 'pants'];
const PRESETS = { hat: ['cap', 'tophat', 'crown', 'beanie', 'cowboy', 'party', 'halo', 'horns', 'bunny'], accessory: ['headphones', 'glasses', 'backpack', 'wings', 'scarf', 'sword'] };
const FACES = ['smile', 'grin', 'cool', 'wink', 'happy', 'angry', 'surprised', 'sleepy', 'cat', 'silly', 'robot', 'blush'];
const PARTS = ['head', 'torso', 'leftArm', 'rightArm', 'leftLeg', 'rightLeg'];
const HEX = /^#[0-9a-f]{6}$/i;
const MEDIA = /^\/api\/media\/\d+$/;
const ATTACH = ['Head', 'Torso', 'Back', 'Waist', 'LeftHand', 'RightHand'];
const SHAPES = ['Block', 'Ball', 'Cylinder', 'Wedge'];
const MATERIALS = ['Plastic', 'SmoothPlastic', 'Neon', 'Wood', 'WoodPlanks', 'Marble', 'Slate', 'Concrete', 'Granite', 'Brick', 'Pebble', 'Cobblestone', 'CorrodedMetal', 'DiamondPlate', 'Foil', 'Metal', 'Grass', 'LeafyGrass', 'Sand', 'Fabric', 'Ice', 'Glass', 'ForceField'];
/** Custom accessory from Nemzz Studio: up to 40 simple parts placed around one body attachment. Returns null if unusable. */
function cleanParts(d) {
  if (!d || !Array.isArray(d.parts)) return null;
  const num = (v, lo, hi) => { const n = Number(v); if (!Number.isFinite(n)) return 0; return Math.round(Math.max(lo, Math.min(hi, n)) * 1000) / 1000; };
  const vec = (v, lo, hi) => [0, 1, 2].map((i) => num(Array.isArray(v) ? v[i] : 0, lo, hi));
  const parts = d.parts.slice(0, 40).filter(Array.isArray).map((p) => [SHAPES.includes(p[0]) ? p[0] : 'Block', vec(p[1], 0.05, 12), vec(p[2], -10, 10), vec(p[3], -360, 360),
    p[4] === 'skin' ? 'skin' : HEX.test(p[4] || '') ? p[4].toLowerCase() : '#a3a2a5', MATERIALS.includes(p[5]) ? p[5] : 'SmoothPlastic', num(p[6], 0, 1)]);
  if (!parts.length) return null;
  return { attach: ATTACH.includes(d.attach) ? d.attach : 'Head', parts };
}
/** A custom body part: parts placed around the normal limb, and whether the normal limb is hidden. */
function cleanBodyPart(d) {
  if (!d || typeof d !== 'object') return null;
  const hide = d.hide !== false;
  const c = Array.isArray(d.parts) && d.parts.length ? cleanParts({ attach: 'Head', parts: d.parts }) : null;
  if (!c && !hide) return null;
  return { hide, parts: c ? c.parts : [] };
}
const DEFAULT_AVATAR = {
  colors: { head: '#f5cd30', torso: '#0d69ac', leftArm: '#f5cd30', rightArm: '#f5cd30', leftLeg: '#4b974b', rightLeg: '#4b974b' },
  body: 'R15', face: null, shirt: null, tshirt: null, pants: null, accessories: [], bodyParts: {},
};

const ITEM_SELECT = `SELECT i.*, u.username AS creator_username, p.display_name AS creator_display_name
  FROM avatar_items i LEFT JOIN users u ON u.id = i.creator_id LEFT JOIN profiles p ON p.user_id = i.creator_id`;
function presentItem(r, owned) {
  return {
    id: r.id, type: r.type, name: r.name, description: r.description, imageUrl: r.image_url, data: r.data || {},
    official: !r.creator_id, creator: r.creator_id ? { id: r.creator_id, username: r.creator_username, displayName: r.creator_display_name || r.creator_username } : null,
    price: r.price || 0, limited: r.is_limited, stock: r.stock, sold: r.sold, remaining: r.is_limited ? Math.max(0, r.stock - r.sold) : null,
    enabled: r.enabled, createdAt: r.created_at,
    owned: owned ? !!owned.has(r.id) : undefined, serial: owned && owned.get ? owned.get(r.id) ?? undefined : undefined,
  };
}
async function ownedMap(userId) {
  const m = new Map();
  if (!userId) return m;
  for (const r of await db.many('SELECT item_id, serial FROM user_items WHERE user_id = $1', [userId])) m.set(r.item_id, r.serial);
  return m;
}
// Official free items (not limited) can be worn by everyone without "getting" them first.
const freeForAll = (r) => !r.creator_id && !r.is_limited && !r.price; // free official items don't need to be "got" first

function cleanAvatar(raw) {
  const a = JSON.parse(JSON.stringify(DEFAULT_AVATAR));
  if (!raw || typeof raw !== 'object') return a;
  if (raw.colors && typeof raw.colors === 'object') for (const k of PARTS) if (HEX.test(raw.colors[k] || '')) a.colors[k] = raw.colors[k].toLowerCase();
  for (const k of ['face', 'shirt', 'tshirt', 'pants']) { const n = Number(raw[k]); a[k] = Number.isInteger(n) && n > 0 ? n : null; }
  if (raw.body === 'R6' || raw.body === 'R15') a.body = raw.body;
  if (raw.bodyParts && typeof raw.bodyParts === 'object') for (const k of BODY_SLOTS) { const n = Number(raw.bodyParts[k]); if (Number.isInteger(n) && n > 0) a.bodyParts[k] = n; }
  if (Array.isArray(raw.accessories)) a.accessories = [...new Set(raw.accessories.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 4);
  return a;
}
/** Turns stored avatar data into a "look" games can draw: colors + face key + clothing images + accessory presets. */
async function lookOf(data) {
  const a = cleanAvatar(data);
  const ids = [a.face, a.shirt, a.tshirt, a.pants, ...a.accessories, ...Object.values(a.bodyParts)].filter(Boolean);
  const items = ids.length ? await db.many('SELECT id, type, image_url, data FROM avatar_items WHERE id = ANY($1::bigint[]) AND enabled', [ids]) : [];
  const byId = new Map(items.map((i) => [i.id, i]));
  const pick = (id, type) => { const i = id && byId.get(id); return i && i.type === type ? i : null; };
  const face = pick(a.face, 'face');
  const look = { body: a.body, colors: a.colors, face: face ? face.data.face : 'smile', shirt: null, tshirt: null, pants: null, accessories: [] };
  for (const k of ['shirt', 'tshirt', 'pants']) { const i = pick(a[k], k); if (i && i.image_url) look[k] = i.image_url; }
  for (const id of a.accessories) { const i = byId.get(id); if (i && (i.type === 'hat' || i.type === 'accessory') && i.data) { if (i.data.preset) look.accessories.push({ preset: i.data.preset, colors: (i.data.colors || []).slice(0, 2) }); else { const c = cleanParts(i.data); if (c) look.accessories.push(c); } } }
  look.bodyParts = {};
  for (const [slot, id] of Object.entries(a.bodyParts)) { const i = pick(id, slot); const c = i && cleanBodyPart(i.data); if (c) look.bodyParts[slot] = c; }
  return look;
}
async function avatarRow(userId) { return db.one('SELECT data, thumb_url FROM avatars WHERE user_id = $1', [userId]); }

// ---------- my avatar ----------
router.get('/me', requireAuth, ah(async (req, res) => {
  const row = await avatarRow(req.user.id);
  const avatar = cleanAvatar(row && row.data);
  res.json({ avatar, look: await lookOf(avatar), thumbUrl: row ? row.thumb_url : null });
}));

router.put('/me', requireAuth, rateLimit({ name: 'avatar-save', max: 120, windowMs: 3_600_000 }), ah(async (req, res) => {
  const avatar = cleanAvatar(req.body.avatar);
  // You can only wear items you own (or official free items).
  const ids = [avatar.face, avatar.shirt, avatar.tshirt, avatar.pants, ...avatar.accessories, ...Object.values(avatar.bodyParts)].filter(Boolean);
  if (ids.length) {
    const rows = await db.many(`SELECT i.id, i.type, i.creator_id, i.is_limited, i.enabled, i.price, (ui.user_id IS NOT NULL) AS owned
      FROM avatar_items i LEFT JOIN user_items ui ON ui.item_id = i.id AND ui.user_id = $2 WHERE i.id = ANY($1::bigint[])`, [ids, req.user.id]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const check = (id, types) => {
      const r = byId.get(id);
      if (!r || !r.enabled) throw bad('One of those items is no longer available.');
      if (!types.includes(r.type)) throw bad('That item can’t be worn there.');
      if (!r.owned && !freeForAll(r)) throw bad('Get the item from the Catalog before wearing it.');
    };
    if (avatar.face) check(avatar.face, ['face']);
    for (const k of ['shirt', 'tshirt', 'pants']) if (avatar[k]) check(avatar[k], [k]);
    for (const [slot, id] of Object.entries(avatar.bodyParts)) check(id, [slot]);
    for (const id of avatar.accessories) check(id, ['hat', 'accessory']);
  }
  let thumb;
  if (req.body.thumbUrl !== undefined) {
    thumb = req.body.thumbUrl === null ? null : str(req.body.thumbUrl, { name: 'Thumbnail', max: 100 });
    if (thumb && !MEDIA.test(thumb)) throw bad('Thumbnail must be an uploaded image.');
  }
  await db.query(`INSERT INTO avatars (user_id, data, thumb_url) VALUES ($1, $2::jsonb, $3)
    ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, thumb_url = COALESCE($4, avatars.thumb_url), updated_at = NOW()`,
  [req.user.id, JSON.stringify(avatar), thumb || null, thumb === undefined ? null : thumb]);
  res.json({ avatar, look: await lookOf(avatar) });
}));

// Public: how a player looks (used by games and profiles)
router.get('/look/:userId', ah(async (req, res) => {
  const id = int(req.params.userId, { required: true, min: 1 });
  const row = await avatarRow(id);
  res.set('Cache-Control', 'public, max-age=30');
  res.json({ look: await lookOf(row && row.data), thumbUrl: row ? row.thumb_url : null });
}));

// ---------- inventory & catalog ----------
router.get('/inventory', requireAuth, ah(async (req, res) => {
  const rows = await db.many(`${ITEM_SELECT} WHERE i.enabled AND (i.id IN (SELECT item_id FROM user_items WHERE user_id = $1) OR (i.creator_id IS NULL AND NOT i.is_limited AND i.price = 0))
    ORDER BY i.type, i.created_at DESC`, [req.user.id]);
  const owned = await ownedMap(req.user.id);
  res.json({ items: rows.map((r) => presentItem(r, owned)) });
}));

router.get('/catalog', rateLimit({ name: 'catalog', max: 240, windowMs: 60_000 }), ah(async (req, res) => {
  const where = ['i.enabled']; const vals = [];
  const type = String(req.query.type || '');
  if (type === 'accessories') where.push("i.type IN ('hat', 'accessory')");
  else if (type === 'body') where.push("i.type IN ('head', 'torso', 'leftArm', 'rightArm', 'leftLeg', 'rightLeg')");
  else if (TYPES.includes(type)) { vals.push(type); where.push(`i.type = $${vals.length}`); }
  if (req.query.limited === '1') where.push('i.is_limited');
  const q = String(req.query.q || '').trim().slice(0, 60);
  if (q) { vals.push('%' + q.replace(/[%_\\]/g, (c) => '\\' + c) + '%'); where.push(`i.name ILIKE $${vals.length}`); }
  if (req.query.creator) { vals.push(String(req.query.creator).toLowerCase().slice(0, 30)); where.push(`lower(u.username) = $${vals.length}`); }
  const sort = req.query.sort === 'popular' ? 'i.sold DESC, i.created_at DESC' : 'i.created_at DESC';
  const page = Math.max(0, Math.min(200, int(req.query.page, { min: 0 }) || 0));
  vals.push(40, page * 40);
  const rows = await db.many(`${ITEM_SELECT} WHERE ${where.join(' AND ')} ORDER BY i.is_limited DESC, ${sort} LIMIT $${vals.length - 1} OFFSET $${vals.length}`, vals);
  const owned = await ownedMap(req.user && req.user.id);
  res.json({ items: rows.map((r) => presentItem(r, req.user ? owned : null)), page, hasMore: rows.length === 40 });
}));

router.get('/items/:id', ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const r = await db.one(`${ITEM_SELECT} WHERE i.id = $1`, [id]);
  if (!r || (!r.enabled && !(req.user && (isStaff(req.user) || req.user.id === r.creator_id)))) throw notFound('Item not found.');
  const owned = await ownedMap(req.user && req.user.id);
  const owners = r.is_limited ? await db.many(`SELECT ui.serial, u.username FROM user_items ui JOIN users u ON u.id = ui.user_id WHERE ui.item_id = $1 ORDER BY ui.serial NULLS LAST LIMIT 20`, [id]) : [];
  res.json({ item: presentItem(r, req.user ? owned : null), owners });
}));

router.post('/items', requireAuth, rateLimit({ name: 'item-create', max: 20, windowMs: 24 * 3_600_000 }), ah(async (req, res) => {
  const staff = isStaff(req.user);
  const type = String(req.body.type || '');
  if (!TYPES.includes(type)) throw bad('Choose an item type.');
  const custom = (type === 'hat' || type === 'accessory') && req.body.data && Array.isArray(req.body.data.parts);
  const bodyPart = BODY_SLOTS.includes(type);
  if (!UGC_TYPES.includes(type) && !custom && !bodyPart && !staff) throw forbidden('Only admins can create faces and preset hats. Build your own hat or accessory in Nemzz Studio instead.');
  const name = str(req.body.name, { name: 'Name', required: true, max: 60 });
  const description = str(req.body.description, { name: 'Description', max: 500 }) || '';
  let imageUrl = null; let data = {};
  if (UGC_TYPES.includes(type)) {
    imageUrl = str(req.body.imageUrl, { name: 'Image', required: true, max: 100 });
    if (!MEDIA.test(imageUrl)) throw bad('Upload the clothing image first.');
    const m = await db.one('SELECT owner_id FROM media WHERE id = $1', [Number(imageUrl.split('/').pop())]);
    if (!m || (m.owner_id !== req.user.id && !staff)) throw bad('You can only use images you uploaded.');
  } else if (type === 'face') {
    const face = String((req.body.data || {}).face || '');
    if (!FACES.includes(face)) throw bad('Choose a face.');
    data = { face };
  } else if (bodyPart) {
    data = cleanBodyPart(req.body.data);
    if (!data) throw bad('Your body part needs at least one part (or hide the normal one).');
  } else if (custom) {
    data = cleanParts(req.body.data);
    if (!data) throw bad('Your accessory needs at least one part.');
    if (req.body.imageUrl) { // optional thumbnail picture
      imageUrl = str(req.body.imageUrl, { name: 'Image', max: 100 });
      if (!MEDIA.test(imageUrl)) throw bad('Upload the thumbnail first.');
      const m = await db.one('SELECT owner_id FROM media WHERE id = $1', [Number(imageUrl.split('/').pop())]);
      if (!m || (m.owner_id !== req.user.id && !staff)) throw bad('You can only use images you uploaded.');
    }
  } else {
    const d = req.body.data || {};
    if (!PRESETS[type].includes(d.preset)) throw bad('Choose a model for this item.');
    const colors = (Array.isArray(d.colors) ? d.colors : []).filter((c) => HEX.test(c)).slice(0, 2);
    while (colors.length < 2) colors.push('#a3a2a5');
    data = { preset: d.preset, colors };
  }
  let limited = false; let stock = null;
  if (bool(req.body.limited)) {
    if (!staff) throw forbidden('Only admins can create Limited items.');
    limited = true; stock = int(req.body.stock, { name: 'Stock', required: true, min: 1, max: 1000000 });
  }
  const price = int(req.body.price, { min: 0, max: 100000 }) || 0;
  const row = await db.one(`INSERT INTO avatar_items (creator_id, type, name, description, image_url, data, is_limited, stock, price)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9) RETURNING *`, [req.user.id, type, name, description, imageUrl, JSON.stringify(data), limited, stock, price]);
  if (!limited) await db.query('INSERT INTO user_items (user_id, item_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.user.id, row.id]);
  const full = await db.one(`${ITEM_SELECT} WHERE i.id = $1`, [row.id]);
  res.status(201).json({ item: presentItem(full, await ownedMap(req.user.id)) });
}));

// Get a (free) item. Limited items hand out numbered copies until the stock runs out.
router.post('/items/:id/get', requireAuth, rateLimit({ name: 'item-get', max: 120, windowMs: 3_600_000 }), ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const result = await db.tx(async (c) => {
    const it = (await c.query('SELECT * FROM avatar_items WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!it || !it.enabled) throw notFound('Item not found.');
    const has = (await c.query('SELECT serial FROM user_items WHERE user_id = $1 AND item_id = $2', [req.user.id, id])).rows[0];
    if (has) return { already: true, serial: has.serial };
    let serial = null;
    if (it.is_limited) {
      if (it.sold >= it.stock) throw bad('Sold out! All copies of this Limited are taken.');
      serial = it.sold + 1;
    }
    const balance = await economy.charge(c, req.user.id, it.price || 0, { kind: 'item', note: `Bought “${it.name}”`, sellerId: it.creator_id, saleKind: 'item_sale' });
    await c.query('UPDATE avatar_items SET sold = sold + 1 WHERE id = $1', [id]);
    await c.query('INSERT INTO user_items (user_id, item_id, serial) VALUES ($1, $2, $3)', [req.user.id, id, serial]);
    return { already: false, serial, balance };
  });
  const r = await db.one(`${ITEM_SELECT} WHERE i.id = $1`, [id]);
  res.json({ item: presentItem(r, await ownedMap(req.user.id)), ...result });
}));

// Creators can change their own item; admins and moderators can change any item (including official ones).
router.patch('/items/:id', requireAuth, ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const r = await db.one('SELECT creator_id FROM avatar_items WHERE id = $1', [id]);
  if (!r) throw notFound('Item not found.');
  if (r.creator_id !== req.user.id && !isStaff(req.user)) throw forbidden('You can only change items you made.');
  const sets = []; const vals = [id];
  if (req.body.price !== undefined) { vals.push(int(req.body.price, { required: true, min: 0, max: 1000000 })); sets.push(`price = $${vals.length}`); }
  if (req.body.name !== undefined) { vals.push(str(req.body.name, { name: 'Name', min: 1, max: 60 })); sets.push(`name = $${vals.length}`); }
  if (req.body.description !== undefined) { vals.push(str(req.body.description, { name: 'Description', max: 500 })); sets.push(`description = $${vals.length}`); }
  if (!sets.length) throw bad('Nothing to change.');
  await db.query(`UPDATE avatar_items SET ${sets.join(', ')} WHERE id = $1`, vals);
  const full = await db.one(`${ITEM_SELECT} WHERE i.id = $1`, [id]);
  res.json({ item: presentItem(full, await ownedMap(req.user.id)) });
}));

router.delete('/items/:id', requireAuth, ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const r = await db.one('SELECT creator_id FROM avatar_items WHERE id = $1', [id]);
  if (!r) throw notFound('Item not found.');
  if (r.creator_id !== req.user.id && !isStaff(req.user)) throw forbidden('You can only remove items you made.');
  await db.query('UPDATE avatar_items SET enabled = FALSE WHERE id = $1', [id]);
  res.json({ ok: true });
}));

module.exports = { router, lookOf };
