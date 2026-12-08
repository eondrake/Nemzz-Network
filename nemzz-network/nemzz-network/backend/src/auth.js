'use strict';
const db = require('./db');
const config = require('./config');
const { HttpError, forbidden, ah, randomToken, hashToken } = require('./util');

const SESSION_SQL = `
  SELECT s.id AS session_id, s.last_used_at,
         u.id, u.username, u.email, u.role, u.status, u.suspended_reason, u.email_verified,
         u.chat_muted_until, u.created_at,
         p.display_name, p.avatar_url, p.avatar_preset
    FROM sessions s
    JOIN users u    ON u.id = s.user_id
    JOIN profiles p ON p.user_id = u.id
   WHERE s.token_hash = $1 AND s.expires_at > NOW()`;

async function loadSession(token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  const row = await db.one(SESSION_SQL, [hashToken(token)]);
  if (!row) return null;
  if (Date.now() - new Date(row.last_used_at).getTime() > 5 * 60_000) {
    db.query('UPDATE sessions SET last_used_at = NOW() WHERE id = $1', [row.session_id]).catch(() => {});
  }
  return row;
}

function tokenFromRequest(req) {
  const h = req.get('authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/** Attaches req.user when a valid bearer token is sent. Never fails the request. */
const attachUser = ah(async (req, _res, next) => {
  const token = tokenFromRequest(req);
  if (token) {
    const s = await loadSession(token);
    if (s) {
      req.user = s;
      req.sessionId = s.session_id;
    }
  }
  next();
});

function requireAuth(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'Please log in to continue.', 'unauthenticated'));
  if (req.user.status === 'suspended') return next(new HttpError(403, 'Your account is suspended.', 'suspended'));
  next();
}

/** Moderators and admins. Permission is always read from the database row, never from the client. */
const requireStaff = [requireAuth, (req, _res, next) =>
  (req.user.role === 'admin' || req.user.role === 'moderator') ? next() : next(forbidden())];

const requireAdmin = [requireAuth, (req, _res, next) =>
  req.user.role === 'admin' ? next() : next(forbidden('Administrator access required.'))];

async function createSession(userId, remember, userAgent) {
  const token = randomToken(32);
  const ms = remember ? config.sessionDaysRemember * 86_400_000 : config.sessionHoursShort * 3_600_000;
  const expiresAt = new Date(Date.now() + ms);
  await db.query(
    'INSERT INTO sessions (user_id, token_hash, user_agent, expires_at) VALUES ($1, $2, $3, $4)',
    [userId, hashToken(token), (userAgent || '').slice(0, 300), expiresAt],
  );
  return { token, expiresAt };
}

const isStaff = (u) => !!u && (u.role === 'admin' || u.role === 'moderator');

module.exports = { loadSession, tokenFromRequest, attachUser, requireAuth, requireStaff, requireAdmin, createSession, isStaff };
