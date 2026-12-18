'use strict';
const http = require('http');
const express = require('express');
const cors = require('cors');
const config = require('./config');
const db = require('./db');
const presence = require('./presence');
const { attachUser } = require('./auth');
const { HttpError } = require('./util');
const socket = require('./socket');
const { emailEnabled } = require('./email');

const app = express();
app.set('trust proxy', 1); // Render puts the app behind one proxy — needed for correct client IPs (rate limits)
app.disable('x-powered-by');

// ---------- CORS: only the frontend origins listed in CLIENT_ORIGIN may call the API ----------
function corsOrigin(origin, cb) {
  if (!origin) return cb(null, true); // server-to-server, curl, health checks
  const list = config.clientOrigins;
  if (!list.length || list.includes('*') || list.includes(origin)) return cb(null, true);
  return cb(null, false);
}
app.use(cors({ origin: corsOrigin, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], allowedHeaders: ['Content-Type', 'Authorization'], maxAge: 600 }));

// ---------- security headers (this server only returns JSON and images) ----------
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  if (config.isProd) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// ---------- health & info ----------
app.get('/', (_req, res) => res.json({ name: 'Nemzz Network API', health: '/health' }));
app.get('/health', async (_req, res) => {
  try {
    await db.query('SELECT 1');
    res.json({ ok: true, db: 'up', uptimeSeconds: Math.round(process.uptime()), onlineUsers: presence.onlineCount() });
  } catch (err) {
    res.status(503).json({ ok: false, db: 'down', error: 'Database unavailable' });
  }
});

app.use(attachUser);

// Media uploads need a bigger body limit, so they are mounted before the normal JSON parser.
app.use('/api/media', require('./routes/media'));
app.use('/api/studio', require('./routes/studio'));

app.use(express.json({ limit: '100kb' }));

app.get('/api/config', (_req, res) => res.json({
  emailEnabled: emailEnabled(),
  adminSetupEnabled: !!config.adminSetupCode && config.adminSetupCode.length >= 12,
  allowedGameHosts: config.allowedGameHosts,
  autoApproveGames: config.autoApproveGames,
  googleClientId: config.googleClientId || null,
  iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }]
    .concat(config.turnUrls.length ? [{ urls: config.turnUrls, username: config.turnUsername, credential: config.turnCredential }] : []),
}));

app.use('/api/auth', require('./routes/auth').router);
app.use('/api/users', require('./routes/users'));
app.use('/api/friends', require('./routes/friends'));
app.use('/api', require('./routes/economy').router);
app.use('/api', require('./routes/home'));
app.use('/api/games', require('./routes/games').router);
app.use('/api/conversations', require('./routes/messages').router);
app.use('/api/community', require('./routes/community').router);
app.use('/api/game-rooms', require('./routes/game-rooms'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/reports', require('./routes/reports').router);
app.use('/api/creator', require('./routes/creator'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/avatar', require('./routes/avatar').router);

// ---------- 404 + errors ----------
app.use((_req, _res, next) => next(new HttpError(404, 'Endpoint not found.', 'not_found')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large.' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body.' });
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err.code === '22P02' || err.code === '22003') return res.status(400).json({ error: 'Invalid value in request.' });
  console.error('[error]', req.method, req.originalUrl, err);
  res.status(500).json({ error: 'Something went wrong on the server. Please try again.' });
});

// ---------- start ----------
const server = http.createServer(app);
socket.init(server, corsOrigin);
require('./economy').startEarning();

server.listen(config.port, () => {
  console.log(`[nemzz] API + Socket.IO listening on port ${config.port} (${config.nodeEnv})`);
  if (config.clientOrigins.length) console.log(`[nemzz] allowed frontend origins: ${config.clientOrigins.join(', ')}`);
});

// ---------- housekeeping ----------
async function cleanup() {
  try {
    await db.query('DELETE FROM sessions WHERE expires_at < NOW()');
    await db.query("DELETE FROM email_tokens WHERE expires_at < NOW() - INTERVAL '1 day'");
    await db.query("DELETE FROM game_rooms WHERE status = 'closed' AND closed_at < NOW() - INTERVAL '7 days'");
    await db.query("DELETE FROM notifications WHERE read_at IS NOT NULL AND created_at < NOW() - INTERVAL '90 days'");
  } catch (err) {
    console.error('[cleanup]', err.message);
  }
}
setTimeout(cleanup, 30_000).unref();
setInterval(cleanup, 60 * 60_000).unref();

function shutdown(signal) {
  console.log(`[nemzz] ${signal} received, shutting down…`);
  server.close(() => db.pool.end().finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));
