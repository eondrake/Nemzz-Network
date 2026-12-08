'use strict';
const config = require('./config');

/**
 * Email delivery over HTTPS (Render's free plan blocks SMTP ports, so no direct Gmail/SMTP).
 * Providers are tried in this order; if one fails (e.g. its daily limit is used up) the next one is tried:
 *   1. Gmail relay  (GMAIL_SCRIPT_URL + GMAIL_SCRIPT_SECRET) — free, sends from your own Gmail, ~100/day
 *   2. Brevo        (BREVO_API_KEY + EMAIL_FROM)            — free 300/day
 *   3. Resend       (RESEND_API_KEY + EMAIL_FROM)           — needs your own domain
 * Without any provider nothing is sent: links are printed to the server log instead.
 * Returns true only if a provider accepted the message.
 */
function providers() {
  const list = [];
  if (config.gmailScriptUrl && config.gmailScriptSecret.length >= 16) list.push('gmail');
  if (config.brevoApiKey) list.push('brevo');
  if (config.resendApiKey) list.push('resend');
  return list;
}
const emailEnabled = () => providers().length > 0;

async function sendWith(p, { to, subject, html, text }) {
  if (p === 'gmail') {
    const res = await fetch(config.gmailScriptUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: config.gmailScriptSecret, to, subject, html, text, name: config.emailFromName }),
      redirect: 'follow',
    });
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (_) { /* Google returned an HTML error page */ }
    if (!res.ok || !data || !data.ok) {
      throw new Error(`Gmail relay refused: ${data && data.error ? data.error : `HTTP ${res.status} ${raw.slice(0, 120)}`}`);
    }
    return true;
  }
  let res;
  if (p === 'brevo') {
    res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': config.brevoApiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: config.emailFromName, email: config.emailFromAddress },
        to: [{ email: to }], subject, htmlContent: html, textContent: text,
      }),
    });
  } else {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.resendApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: config.emailFrom, to: [to], subject, html, text }),
    });
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return true;
}

async function sendEmail(msg) {
  const list = providers();
  if (!list.length) {
    console.log(`[email:not-configured] To: ${msg.to} | ${msg.subject}\n${msg.text}`);
    return false;
  }
  for (const p of list) {
    try {
      await sendWith(p, msg);
      return true;
    } catch (err) {
      console.error(`[email:${p}] ${err.message}${list.indexOf(p) < list.length - 1 ? ' — trying next provider' : ''}`);
    }
  }
  console.log(`[email:failed] To: ${msg.to} | ${msg.subject}\n${msg.text}`);
  return false;
}

function linkTo(hashPath) {
  const base = config.appUrl || '';
  return `${base}/#${hashPath}`;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function layout(title, bodyHtml) {
  return `<div style="font-family:Arial,sans-serif;background:#0d0a1a;padding:32px;color:#eee">
    <div style="max-width:520px;margin:auto;background:#17122b;border-radius:16px;padding:28px;border:1px solid #2e2450">
      <h2 style="color:#b69cff;margin-top:0">NEMZZ NETWORK</h2>
      <h3 style="color:#fff">${title}</h3>${bodyHtml}
      <p style="color:#888;font-size:12px;margin-top:28px">You're receiving this because you have a Nemzz Network account.</p>
    </div></div>`;
}

async function sendVerification(email, username, token) {
  const url = linkTo(`/verify?token=${encodeURIComponent(token)}`);
  return sendEmail({
    to: email,
    subject: 'Verify your Nemzz Network account',
    text: `Hi ${username}, verify your account: ${url}`,
    html: layout('Verify your email', `<p>Hi ${escapeHtml(username)}, welcome aboard!</p>
      <p><a href="${url}" style="display:inline-block;background:#7c4dff;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none">Verify email</a></p>
      <p style="color:#888;font-size:12px">If you didn't create this account, you can ignore this email.</p>`),
  });
}

async function sendPasswordReset(email, username, token) {
  const url = linkTo(`/reset-password?token=${encodeURIComponent(token)}`);
  return sendEmail({
    to: email,
    subject: 'Reset your Nemzz Network password',
    text: `Hi ${username}, reset your password (valid for 1 hour): ${url}`,
    html: layout('Reset your password', `<p>Hi ${escapeHtml(username)}, this link is valid for 1 hour.</p>
      <p><a href="${url}" style="display:inline-block;background:#7c4dff;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none">Choose a new password</a></p>
      <p style="color:#888;font-size:12px">If you didn't ask for this, you can ignore this email.</p>`),
  });
}

async function sendAnnouncement(email, username, title, body) {
  const url = linkTo('/');
  return sendEmail({
    to: email,
    subject: `Nemzz Network: ${title}`,
    text: `Hi ${username},\n\n${title}\n\n${body}\n\n${url}\n\nTo stop these emails, turn off "Community announcements" in Settings → Notifications.`,
    html: layout(escapeHtml(title), `<p>Hi ${escapeHtml(username)},</p><p style="white-space:pre-wrap">${escapeHtml(body)}</p>
      <p><a href="${url}" style="display:inline-block;background:#7c4dff;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none">Open Nemzz Network</a></p>
      <p style="color:#888;font-size:12px">To stop these emails, turn off “Community announcements” in Settings → Notifications.</p>`),
  });
}

module.exports = { sendEmail, emailEnabled, sendVerification, sendPasswordReset, sendAnnouncement };
