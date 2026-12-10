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
  // Sign in with Google: the OAuth Web client ID from Google Cloud Console (ends with .apps.googleusercontent.com)
  googleClientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
  // Calls: optional TURN relay (helps calls connect on strict mobile/school networks). Comma-separated turn: URLs.
  turnUrls: list(process.env.TURN_URLS),
  turnUsername: process.env.TURN_USERNAME || '',
  turnCredential: process.env.TURN_CREDENTIAL || '',
  // Secret code that lets a logged-in user claim the admin role (Settings → Account → Admin access)
  adminSetupCode: (process.env.ADMIN_SETUP_CODE || '').trim(),
  // Optional: comma-separated hostnames allowed for game embeds, e.g. "pages.dev,mygames.com". Empty = any https host.
  allowedGameHosts: list(process.env.ALLOWED_GAME_HOSTS).map((h) => h.toLowerCase()),
  // Email. Render's free plan blocks SMTP (Gmail app passwords won't work), so email is sent over HTTPS.
  // Brevo (free, no domain needed): BREVO_API_KEY + EMAIL_FROM_ADDRESS (the sender you verified in Brevo, e.g. your Gmail).
  // Resend: RESEND_API_KEY + EMAIL_FROM. Without either, links are written to the server log instead.
  // Gmail via Google Apps Script (free, sends from your own Gmail, ~100/day). See backend/email-relay/gmail-relay.gs
  gmailScriptUrl: (process.env.GMAIL_SCRIPT_URL || '').trim(),
  gmailScriptSecret: process.env.GMAIL_SCRIPT_SECRET || '',
  brevoApiKey: process.env.BREVO_API_KEY || '',
  resendApiKey: process.env.RESEND_API_KEY || '',
  emailFrom: process.env.EMAIL_FROM || 'Nemzz Network <onboarding@resend.dev>',
  emailFromAddress: process.env.EMAIL_FROM_ADDRESS || ((process.env.EMAIL_FROM || '').match(/<([^>]+)>/) || [])[1] || '',
  emailFromName: process.env.EMAIL_FROM_NAME || ((process.env.EMAIL_FROM || '').split('<')[0].trim()) || 'Nemzz Network',
  // Max players emailed per announcement (protects the free daily email limit)
  // (defaults: 250 with Brevo/Resend, 40 with only the Gmail relay so sign-up emails still have room that day)
  announcementEmailLimit: Number(process.env.ANNOUNCEMENT_EMAIL_LIMIT)
    || (process.env.BREVO_API_KEY || process.env.RESEND_API_KEY ? 250 : 40),
  // Games published by players go live immediately. Set AUTO_APPROVE_GAMES=false to require admin approval.
  autoApproveGames: process.env.AUTO_APPROVE_GAMES !== 'false',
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
if (config.gmailScriptUrl && config.gmailScriptSecret.length < 16) {
  console.warn('[config] GMAIL_SCRIPT_URL is set but GMAIL_SCRIPT_SECRET is missing or shorter than 16 characters — Gmail emails are disabled.');
}
if (config.brevoApiKey && !config.emailFromAddress) {
  console.warn('[config] BREVO_API_KEY is set but EMAIL_FROM_ADDRESS is empty — emails will be rejected. Set it to the sender you verified in Brevo.');
}
if (config.isProd && config.clientOrigins.length === 0) {
  console.warn('[config] CLIENT_ORIGIN is empty — every website origin will be allowed to call the API.');
}

module.exports = config;
