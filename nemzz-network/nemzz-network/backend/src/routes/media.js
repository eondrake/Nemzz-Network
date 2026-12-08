'use strict';
const express = require('express');
const db = require('../db');
const { requireAuth, isStaff } = require('../auth');
const { ah, bad, notFound, int, rateLimit } = require('../util');

const router = express.Router();

/** Detect the real file type from its first bytes — never trust the declared type alone. */
function sniff(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length > 6 && (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a')) return 'image/gif';
  return null;
}

// Body: { dataUrl: "data:image/png;base64,...." }
router.post('/', express.json({ limit: '4.5mb' }), requireAuth,
  rateLimit({ name: 'upload', max: 30, windowMs: 60 * 60_000 }), ah(async (req, res) => {
    const dataUrl = typeof req.body.dataUrl === 'string' ? req.body.dataUrl : '';
    const m = dataUrl.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
    if (!m) throw bad('Upload a PNG, JPEG, WEBP or GIF image.');
    const buf = Buffer.from(m[2], 'base64');
    const mime = sniff(buf);
    if (!mime) throw bad('That file is not a valid image.');
    const maxBytes = isStaff(req.user) ? 3 * 1024 * 1024 : 1024 * 1024;
    if (buf.length > maxBytes) throw bad(`Image is too large (max ${maxBytes / 1024 / 1024} MB).`);
    const row = await db.one(
      'INSERT INTO media (owner_id, mime, size_bytes, data) VALUES ($1, $2, $3, $4) RETURNING id', [req.user.id, mime, buf.length, buf]);
    res.status(201).json({ url: `/api/media/${row.id}` });
  }));

router.get('/:id', ah(async (req, res) => {
  const id = int(req.params.id, { required: true, min: 1 });
  const row = await db.one('SELECT mime, data FROM media WHERE id = $1', [id]);
  if (!row) throw notFound('Image not found.');
  res.set({
    'Content-Type': row.mime,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  res.send(row.data);
}));

module.exports = router;
