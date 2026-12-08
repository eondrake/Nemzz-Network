'use strict';
const crypto = require('crypto');
const config = require('./config');

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || undefined;
  }
}
const bad = (msg, code) => new HttpError(400, msg, code);
const forbidden = (msg = 'You do not have permission to do that.') => new HttpError(403, msg, 'forbidden');
const notFound = (msg = 'Not found.') => new HttpError(404, msg, 'not_found');

/** Wrap async route handlers so thrown errors reach the error middleware. */
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- tokens ----------
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
/** Tokens are stored only as HMAC hashes so a database leak does not leak live sessions. */
const hashToken = (token) => crypto.createHmac('sha256', config.sessionSecret).update(String(token)).digest('hex');

// ---------- validation ----------
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

function str(v, { name = 'Field', min = 0, max = 1000, required = false, trim = true } = {}) {
  if (v === undefined || v === null) {
    if (required) throw bad(`${name} is required.`);
    return null;
  }
  if (typeof v !== 'string') throw bad(`${name} must be text.`);
  let s = trim ? v.trim() : v;
  // strip control characters except newline / tab
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  if (required && s.length === 0) throw bad(`${name} is required.`);
  if (s.length < min) throw bad(`${name} must be at least ${min} characters.`);
  if (s.length > max) throw bad(`${name} must be at most ${max} characters.`);
  return s;
}

function int(v, { name = 'Value', min = -Infinity, max = Infinity, required = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw bad(`${name} is required.`);
    return null;
  }
  const n = Number(v);
  if (!Number.isInteger(n)) throw bad(`${name} must be a whole number.`);
  if (n < min || n > max) throw bad(`${name} must be between ${min} and ${max}.`);
  return n;
}

function bool(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === 1 || v === '1') return true;
  if (v === 'false' || v === 0 || v === '0') return false;
  throw bad('Expected true or false.');
}

function oneOf(v, options, name = 'Value') {
  if (v === undefined || v === null) return null;
  if (!options.includes(v)) throw bad(`${name} must be one of: ${options.join(', ')}.`);
  return v;
}

function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) throw bad('Password must be at least 8 characters.');
  if (pw.length > 128) throw bad('Password must be at most 128 characters.');
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) throw bad('Password must contain at least one letter and one number.');
  return pw;
}

/** Image URLs may be https:// links or media uploaded to this server (/api/media/<id>). */
function imageUrl(v, name = 'Image URL') {
  const s = str(v, { name, max: 1000 });
  if (!s) return null;
  if (/^\/api\/media\/\d+$/.test(s)) return s;
  let u;
  try { u = new URL(s); } catch { throw bad(`${name} is not a valid URL.`); }
  if (u.protocol !== 'https:') throw bad(`${name} must start with https://`);
  return u.toString();
}

/** Game URLs must be https and (optionally) on an allow-listed host. */
function gameUrl(v) {
  const s = str(v, { name: 'Game URL', required: true, max: 1000 });
  let u;
  try { u = new URL(s); } catch { throw bad('Game URL is not a valid URL.'); }
  if (u.protocol !== 'https:') throw bad('Game URL must start with https:// (secure games only).');
  if (u.username || u.password) throw bad('Game URL must not contain credentials.');
  const host = u.hostname.toLowerCase();
  if (config.allowedGameHosts.length) {
    const ok = config.allowedGameHosts.some((h) => host === h || host.endsWith('.' + h));
    if (!ok) throw bad(`Game host "${host}" is not in ALLOWED_GAME_HOSTS (${config.allowedGameHosts.join(', ')}).`);
  }
  return u.toString();
}

// ---------- in-memory rate limiting (single server instance) ----------
const buckets = new Map();
/** Returns true if the action is allowed, false if the limit is hit. */
function hit(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset <= now) {
    b = { count: 0, reset: now + windowMs };
    buckets.set(key, b);
  }
  b.count += 1;
  return b.count <= max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset <= now) buckets.delete(k);
}, 60_000).unref();

/** Express middleware. keyFn defaults to the client IP (+ user id when logged in). */
function rateLimit({ name, max, windowMs, keyFn }) {
  return (req, res, next) => {
    const key = `${name}:${keyFn ? keyFn(req) : (req.user ? 'u' + req.user.id : 'ip' + req.ip)}`;
    if (!hit(key, max, windowMs)) {
      res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
      return next(new HttpError(429, 'Too many requests. Please slow down and try again shortly.', 'rate_limited'));
    }
    next();
  };
}

const roomCode = () => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) s += alphabet[bytes[i] % alphabet.length];
  return s;
};

const slugify = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '')
  .trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 80);

module.exports = {
  HttpError, bad, forbidden, notFound, ah,
  randomToken, hashToken,
  USERNAME_RE, EMAIL_RE, str, int, bool, oneOf, validatePassword, imageUrl, gameUrl,
  hit, rateLimit, roomCode, slugify,
};
