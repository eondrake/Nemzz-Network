'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const config = require('../config');
const { requireAuth, createSession } = require('../auth');
const {
  ah, bad, HttpError, str, bool, USERNAME_RE, EMAIL_RE, validatePassword, randomToken, hashToken, rateLimit, hit,
} = require('../util');
const { sendVerification, sendPasswordReset, emailEnabled } = require('../email');
const { emitToUser, getIo } = require('../notify');

const router = express.Router();
const BCRYPT_ROUNDS = 12;
const GOOGLE_ONLY = '!google'; // password_hash value for accounts that only sign in with Google
// Used to keep login timing similar when the account doesn't exist.
const DUMMY_HASH = bcrypt.hashSync('nemzz-dummy-password-1', 10);

async function meResponse(userId) {
  const r = await db.one(`
    SELECT u.id, u.username, u.email, u.role, u.status, u.suspended_reason, u.email_verified, u.created_at, u.chat_muted_until,
           (u.password_hash <> '!google') AS has_password, (u.google_sub IS NOT NULL) AS google_linked, u.neblock,
           p.*
      FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`, [userId]);
  if (!r) return null;
  return {
    id: r.id,
    username: r.username,
    email: r.email,
    role: r.role,
    status: r.status,
    neblock: Number(r.neblock || 0),
    suspendedReason: r.suspended_reason,
    emailVerified: r.email_verified,
    chatMutedUntil: r.chat_muted_until,
    createdAt: r.created_at,
    displayName: r.display_name || r.username,
    avatarUrl: r.avatar_url,
    avatarPreset: r.avatar_preset,
    bio: r.bio,
    bannerUrl: r.banner_url,
    favoriteGameId: r.favorite_game_id,
    settings: {
      profileVisibility: r.profile_visibility,
      showOnline: r.show_online,
      whoCanMessage: r.who_can_message,
      whoCanFriend: r.who_can_friend,
      accentColor: r.accent_color,
      reduceMotion: r.reduce_motion,
      compactMode: r.compact_mode,
      notifyFriendRequests: r.notify_friend_requests,
      notifyMessages: r.notify_messages,
      notifyInvites: r.notify_invites,
      notifyCommunity: r.notify_community,
    },
    emailServiceEnabled: emailEnabled(),
    hasPassword: r.has_password,
    googleLinked: r.google_linked,
  };
}

async function issueEmailToken(userId, purpose, ttlMs) {
  const token = randomToken(32);
  await db.query(`UPDATE email_tokens SET used_at = NOW() WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL`, [userId, purpose]);
  await db.query(
    'INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at) VALUES ($1, $2, $3, $4)',
    [userId, purpose, hashToken(token), new Date(Date.now() + ttlMs)],
  );
  return token;
}

async function consumeEmailToken(token, purpose) {
  if (typeof token !== 'string' || token.length > 200) throw bad('Invalid or expired link.');
  const row = await db.one(
    `UPDATE email_tokens SET used_at = NOW()
      WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > NOW()
      RETURNING user_id`, [hashToken(token), purpose]);
  if (!row) throw bad('This link is invalid or has expired. Please request a new one.');
  return row.user_id;
}

// ---------- availability ----------
router.get('/username-available', rateLimit({ name: 'uname', max: 60, windowMs: 60_000 }), ah(async (req, res) => {
  const username = String(req.query.username || '');
  if (!USERNAME_RE.test(username)) return res.json({ available: false, reason: '3–20 letters, numbers or underscores.' });
  const r = await db.one('SELECT 1 AS x FROM users WHERE LOWER(username) = LOWER($1)', [username]);
  res.json({ available: !r, reason: r ? 'That username is taken.' : null });
}));

// ---------- register ----------
router.post('/register', rateLimit({ name: 'register', max: 5, windowMs: 60 * 60_000, keyFn: (r) => r.ip }), ah(async (req, res) => {
  const username = str(req.body.username, { name: 'Username', required: true, max: 20 });
  const email = str(req.body.email, { name: 'Email', required: true, max: 254 }).toLowerCase();
  const password = req.body.password;
  if (!USERNAME_RE.test(username)) throw bad('Username must be 3–20 characters: letters, numbers or underscores.');
  if (!EMAIL_RE.test(email)) throw bad('Please enter a valid email address.');
  validatePassword(password);
  if (req.body.confirmPassword !== undefined && req.body.confirmPassword !== password) throw bad('Passwords do not match.');
  const remember = bool(req.body.remember) ?? true;

  const taken = await db.one(
    'SELECT LOWER(username) = LOWER($1) AS uname, LOWER(email) = LOWER($2) AS mail FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($2) LIMIT 1',
    [username, email]);
  if (taken?.uname) throw bad('That username is taken.', 'username_taken');
  if (taken?.mail) throw bad('An account with that email already exists.', 'email_taken');

  const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  let user;
  try {
    user = await db.tx(async (c) => {
      const u = (await c.query(
        'INSERT INTO users (username, email, password_hash) VALUES ($1, $2, $3) RETURNING id, username, email', [username, email, hash])).rows[0];
      await c.query('INSERT INTO profiles (user_id, display_name) VALUES ($1, $2)', [u.id, username]);
      return u;
    });
  } catch (err) {
    if (err.code === '23505') throw bad('That username or email is already registered.');
    throw err;
  }

  // Email verification now happens with "Continue with Google" (no verification emails are sent).
  const emailSent = false;
  const session = await createSession(user.id, remember, req.get('user-agent'));
  res.status(201).json({ token: session.token, expiresAt: session.expiresAt, user: await meResponse(user.id), verificationEmailSent: emailSent });
}));

// ---------- login ----------
router.post('/login', rateLimit({ name: 'login-ip', max: 20, windowMs: 15 * 60_000, keyFn: (r) => r.ip }), ah(async (req, res) => {
  const identifier = str(req.body.identifier, { name: 'Email or username', required: true, max: 254 });
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const remember = bool(req.body.remember) ?? false;
  if (!hit('login-id:' + identifier.toLowerCase(), 8, 15 * 60_000)) {
    throw new HttpError(429, 'Too many login attempts for this account. Try again in 15 minutes.', 'rate_limited');
  }
  const user = await db.one(
    'SELECT id, password_hash, status, suspended_reason FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1) LIMIT 1',
    [identifier]);
  if (user && user.password_hash === GOOGLE_ONLY) {
    await bcrypt.compare(password.slice(0, 128), DUMMY_HASH);
    throw new HttpError(401, 'This account signs in with Google. Use "Continue with Google", or set a password in Settings after signing in.', 'google_only');
  }
  const ok = await bcrypt.compare(password.slice(0, 128), user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) throw new HttpError(401, 'Incorrect email/username or password.', 'bad_credentials');
  if (user.status === 'suspended') {
    throw new HttpError(403, `Your account is suspended${user.suspended_reason ? ': ' + user.suspended_reason : '.'}`, 'suspended');
  }
  const session = await createSession(user.id, remember, req.get('user-agent'));
  res.json({ token: session.token, expiresAt: session.expiresAt, user: await meResponse(user.id) });
}));

// ---------- session ----------
router.get('/me', requireAuth, ah(async (req, res) => {
  res.json({ user: await meResponse(req.user.id) });
}));

router.post('/logout', requireAuth, ah(async (req, res) => {
  await db.query('DELETE FROM sessions WHERE id = $1', [req.sessionId]);
  const io = getIo();
  if (io) {
    const sockets = await io.in('user:' + req.user.id).fetchSockets();
    sockets.filter((s) => s.data.sessionId === req.sessionId).forEach((s) => s.disconnect(true));
  }
  res.json({ ok: true });
}));

router.post('/logout-all', requireAuth, ah(async (req, res) => {
  await db.query('DELETE FROM sessions WHERE user_id = $1', [req.user.id]);
  const io = getIo();
  if (io) io.in('user:' + req.user.id).disconnectSockets(true);
  res.json({ ok: true });
}));

// ---------- email verification ----------
router.post('/verify-email', rateLimit({ name: 'verify', max: 20, windowMs: 15 * 60_000 }), ah(async (req, res) => {
  const userId = await consumeEmailToken(req.body.token, 'verify');
  await db.query('UPDATE users SET email_verified = TRUE WHERE id = $1', [userId]);
  emitToUser(userId, 'account:updated', {});
  res.json({ ok: true });
}));

router.post('/resend-verification', requireAuth, rateLimit({ name: 'resend', max: 3, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  if (req.user.email_verified) return res.json({ ok: true, alreadyVerified: true });
  const token = await issueEmailToken(req.user.id, 'verify', 48 * 3_600_000);
  const sent = await sendVerification(req.user.email, req.user.username, token);
  res.json({ ok: true, sent, emailServiceEnabled: emailEnabled() });
}));

// ---------- password reset ----------
router.post('/forgot-password', rateLimit({ name: 'forgot', max: 5, windowMs: 60 * 60_000, keyFn: (r) => r.ip }), ah(async (req, res) => {
  const email = str(req.body.email, { name: 'Email', required: true, max: 254 }).toLowerCase();
  const user = await db.one("SELECT id, username, email FROM users WHERE LOWER(email) = LOWER($1) AND status = 'active'", [email]);
  if (user) {
    const token = await issueEmailToken(user.id, 'reset', 3_600_000);
    await sendPasswordReset(user.email, user.username, token);
  }
  // Same answer whether or not the account exists, so emails cannot be enumerated.
  res.json({ ok: true, emailServiceEnabled: emailEnabled() });
}));

router.post('/reset-password', rateLimit({ name: 'reset', max: 10, windowMs: 60 * 60_000, keyFn: (r) => r.ip }), ah(async (req, res) => {
  validatePassword(req.body.password);
  if (req.body.confirmPassword !== undefined && req.body.confirmPassword !== req.body.password) throw bad('Passwords do not match.');
  const userId = await consumeEmailToken(req.body.token, 'reset');
  const hash = await bcrypt.hash(req.body.password, BCRYPT_ROUNDS);
  await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, userId]);
  await db.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  const io = getIo();
  if (io) io.in('user:' + userId).disconnectSockets(true);
  res.json({ ok: true });
}));

// ---------- account changes ----------
router.post('/change-password', requireAuth, rateLimit({ name: 'chpw', max: 10, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const row = await db.one('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  const settingFirstPassword = row.password_hash === GOOGLE_ONLY; // Google accounts can set a password without a current one
  if (!settingFirstPassword && !(await bcrypt.compare(String(req.body.currentPassword || '').slice(0, 128), row.password_hash))) {
    throw bad('Your current password is incorrect.');
  }
  validatePassword(req.body.newPassword);
  const hash = await bcrypt.hash(req.body.newPassword, BCRYPT_ROUNDS);
  await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, req.user.id]);
  // sign out every other device
  await db.query('DELETE FROM sessions WHERE user_id = $1 AND id <> $2', [req.user.id, req.sessionId]);
  res.json({ ok: true });
}));

router.patch('/account', requireAuth, rateLimit({ name: 'acct', max: 10, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const row = await db.one('SELECT password_hash, username, email FROM users WHERE id = $1', [req.user.id]);
  if (row.password_hash === GOOGLE_ONLY) throw bad('Set a password first (Change password, below), then use it to change your username or email.');
  if (!(await bcrypt.compare(String(req.body.currentPassword || '').slice(0, 128), row.password_hash))) {
    throw bad('Enter your current password to change account details.');
  }
  const username = str(req.body.username, { name: 'Username', max: 20 });
  const email = str(req.body.email, { name: 'Email', max: 254 });
  let emailChanged = false;
  if (username && username !== row.username) {
    if (!USERNAME_RE.test(username)) throw bad('Username must be 3–20 characters: letters, numbers or underscores.');
    const t = await db.one('SELECT 1 AS x FROM users WHERE LOWER(username) = LOWER($1) AND id <> $2', [username, req.user.id]);
    if (t) throw bad('That username is taken.');
    await db.query('UPDATE users SET username = $1 WHERE id = $2', [username, req.user.id]);
  }
  if (email && email.toLowerCase() !== row.email.toLowerCase()) {
    if (!EMAIL_RE.test(email)) throw bad('Please enter a valid email address.');
    const t = await db.one('SELECT 1 AS x FROM users WHERE LOWER(email) = LOWER($1) AND id <> $2', [email, req.user.id]);
    if (t) throw bad('That email is already in use.');
    await db.query('UPDATE users SET email = $1, email_verified = FALSE, google_sub = NULL WHERE id = $2', [email.toLowerCase(), req.user.id]);
    emailChanged = true;
  }
  res.json({ user: await meResponse(req.user.id), emailChanged });
}));

// ---------- claim admin with the secret ADMIN_SETUP_CODE ----------
router.post('/claim-admin', requireAuth, rateLimit({ name: 'claim-admin', max: 5, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const code = String(req.body.code || '');
  if (!config.adminSetupCode || config.adminSetupCode.length < 12) {
    throw bad('Admin setup is disabled. Set ADMIN_SETUP_CODE (12+ characters) on the server to enable it.');
  }
  const a = Buffer.from(code);
  const b = Buffer.from(config.adminSetupCode);
  if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) throw new HttpError(403, 'Incorrect admin setup code.');
  await db.query("UPDATE users SET role = 'admin' WHERE id = $1", [req.user.id]);
  await db.query(
    "INSERT INTO moderation_actions (moderator_id, target_user_id, action, reason) VALUES ($1, $1, 'claim_admin', 'Used ADMIN_SETUP_CODE')",
    [req.user.id]);
  res.json({ user: await meResponse(req.user.id) });
}));


// =====================================================================
// Sign in with Google (verifies the player's email without sending any email)
// =====================================================================
/** Checks a Google ID token with Google and returns its verified claims. */
async function verifyGoogleCredential(credential) {
  if (!config.googleClientId) throw bad('Google sign-in is not set up on this server yet.');
  if (typeof credential !== 'string' || credential.length > 4096) throw bad('Invalid Google sign-in.');
  let claims;
  try {
    const res = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
    claims = await res.json();
    if (!res.ok) throw new Error(claims.error_description || 'rejected');
  } catch (err) {
    throw new HttpError(401, 'Google could not confirm this sign-in. Please try again.', 'google_invalid');
  }
  const issOk = claims.iss === 'accounts.google.com' || claims.iss === 'https://accounts.google.com';
  if (claims.aud !== config.googleClientId || !issOk || Number(claims.exp) * 1000 < Date.now()) {
    throw new HttpError(401, 'This Google sign-in is not valid for Nemzz Network.', 'google_invalid');
  }
  if (claims.email_verified !== 'true' && claims.email_verified !== true) {
    throw new HttpError(401, 'Your Google email address is not verified by Google.', 'google_unverified');
  }
  return { sub: String(claims.sub), email: String(claims.email).toLowerCase(), name: claims.name || '', picture: claims.picture || null };
}

async function uniqueUsername(base) {
  let name = String(base || 'player').normalize('NFKD').replace(/[^A-Za-z0-9_]/g, '').slice(0, 16);
  if (name.length < 3) name = 'player';
  for (let i = 0; i < 50; i++) {
    const candidate = i === 0 ? name : `${name.slice(0, 16)}${Math.floor(1000 + Math.random() * 9000)}`;
    const taken = await db.one('SELECT 1 AS x FROM users WHERE LOWER(username) = LOWER($1)', [candidate]);
    if (!taken) return candidate;
  }
  return 'player' + Date.now().toString().slice(-8);
}

// Log in or create an account with Google.
router.post('/google', rateLimit({ name: 'google', max: 30, windowMs: 15 * 60_000, keyFn: (r) => r.ip }), ah(async (req, res) => {
  const g = await verifyGoogleCredential(req.body.credential);
  const remember = bool(req.body.remember) ?? true;
  let user = await db.one('SELECT id, status, suspended_reason FROM users WHERE google_sub = $1', [g.sub]);
  let created = false;
  if (!user) {
    const byEmail = await db.one('SELECT id, status, suspended_reason, email_verified FROM users WHERE LOWER(email) = LOWER($1)', [g.email]);
    if (byEmail) {
      // Google proves this person owns the email. If the account was never verified, someone else may have
      // registered it first, so remove the old password and sessions; the owner can set a new password.
      if (!byEmail.email_verified) {
        await db.query("UPDATE users SET password_hash = $1 WHERE id = $2", [GOOGLE_ONLY, byEmail.id]);
        await db.query('DELETE FROM sessions WHERE user_id = $1', [byEmail.id]);
      }
      await db.query('UPDATE users SET google_sub = $1, email_verified = TRUE WHERE id = $2', [g.sub, byEmail.id]);
      user = byEmail;
    } else {
      const username = await uniqueUsername(g.name || g.email.split('@')[0]);
      user = await db.tx(async (c) => {
        const u = (await c.query(
          'INSERT INTO users (username, email, password_hash, email_verified, google_sub) VALUES ($1, $2, $3, TRUE, $4) RETURNING id, status',
          [username, g.email, GOOGLE_ONLY, g.sub])).rows[0];
        await c.query('INSERT INTO profiles (user_id, display_name, avatar_url) VALUES ($1, $2, $3)',
          [u.id, (g.name || username).slice(0, 40), /^https:\/\//.test(g.picture || '') ? g.picture : null]);
        return u;
      });
      created = true;
    }
  }
  if (user.status === 'suspended') {
    throw new HttpError(403, `Your account is suspended${user.suspended_reason ? ': ' + user.suspended_reason : '.'}`, 'suspended');
  }
  const session = await createSession(user.id, remember, req.get('user-agent'));
  res.json({ token: session.token, expiresAt: session.expiresAt, user: await meResponse(user.id), created });
}));

// Connect Google to the account you're logged into (this verifies the account).
router.post('/google/link', requireAuth, rateLimit({ name: 'google-link', max: 10, windowMs: 60 * 60_000 }), ah(async (req, res) => {
  const g = await verifyGoogleCredential(req.body.credential);
  const other = await db.one('SELECT id FROM users WHERE (google_sub = $1 OR LOWER(email) = LOWER($2)) AND id <> $3', [g.sub, g.email, req.user.id]);
  if (other) throw bad('That Google account is already used by another Nemzz account.');
  // The verified Google email becomes the account's email.
  await db.query('UPDATE users SET google_sub = $1, email = $2, email_verified = TRUE WHERE id = $3', [g.sub, g.email, req.user.id]);
  res.json({ user: await meResponse(req.user.id) });
}));

module.exports = { router, meResponse };
