'use strict';
require('dotenv').config();

const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);
const nodeEnv = process.env.NODE_ENV || 'development';
const isProd = nodeEnv === 'production';

const config = {
  nodeEnv,
  isProd,
  port: Number(process.env.PORT) || 4000,
  databaseUrl: process.env.DATABASE_URL || '',
  // DATABASE_SSL=true forces SSL (needed for Render's *External* database URL). The Internal URL does not need it.
  databaseSsl: process.env.DATABASE_SSL
    ? process.env.DATABASE_SSL === 'true'
    : /\.render\.com/.test(process.env.DATABASE_URL || ''),
  sessionSecret: process.env.SESSION_SECRET || '',
  clientOrigins: list(process.env.CLIENT_ORIGIN),
  // Public URL of the frontend, used in email links (verification / password reset)
  appUrl: (process.env.APP_URL || list(process.env.CLIENT_ORIGIN)[0] || '').replace(/\/$/, ''),
  // Secret code that lets a logged-in user claim the admin role (Settings → Account → Admin access)
  adminSetupCode: process.env.ADMIN_SETUP_CODE || '',
  // Optional: comma-separated hostnames allowed for game embeds, e.g. "pages.dev,mygames.com". Empty = any https host.
  allowedGameHosts: list(process.env.ALLOWED_GAME_HOSTS).map((h) => h.toLowerCase()),
  // Optional email (Resend.com). Without it, verification/reset links are written to the server log.
  resendApiKey: process.env.RESEND_API_KEY || '',
  emailFrom: process.env.EMAIL_FROM || 'Nemzz Network <onboarding@resend.dev>',
  // true = games published by players go live immediately; false = an admin must approve them first
  autoApproveGames: process.env.AUTO_APPROVE_GAMES === 'true',
  sessionDaysRemember: 30,
  sessionHoursShort: 24,
};

if (!config.databaseUrl) {
  console.error('[config] DATABASE_URL is not set. Add it in Render → Environment (or in backend/.env locally).');
  process.exit(1);
}
if (!config.sessionSecret || config.sessionSecret.length < 32) {
  if (config.isProd) {
    console.error('[config] SESSION_SECRET must be set to a random string of at least 32 characters.');
    process.exit(1);
  }
  config.sessionSecret = config.sessionSecret || 'dev-only-insecure-secret-change-me-0123456789';
  console.warn('[config] Using a development SESSION_SECRET. Never do this in production.');
}
if (config.isProd && config.clientOrigins.length === 0) {
  console.warn('[config] CLIENT_ORIGIN is empty — every website origin will be allowed to call the API.');
}

module.exports = config;
