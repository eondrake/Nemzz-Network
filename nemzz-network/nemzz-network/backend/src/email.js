'use strict';
const config = require('./config');

/**
 * Email delivery. Two providers are supported, both over HTTPS (Render's free plan blocks SMTP ports):
 *   - Brevo  (BREVO_API_KEY)  — free 300 emails/day, can send from a verified Gmail address, no domain needed
 *   - Resend (RESEND_API_KEY) — needs your own domain to email anyone other than yourself
 * Without either key nothing is sent: links are printed to the server log instead.
 * Returns true only if the provider accepted the message.
 */
function provider() {
  if (config.brevoApiKey) return 'brevo';
  if (config.resendApiKey) return 'resend';
  return null;
}
const emailEnabled = () => !!provider();

async function sendEmail({ to, subject, html, text }) {
  const p = provider();
  if (!p) {
    console.log(`[email:not-configured] To: ${to} | ${subject}\n${text}`);
    return false;
  }
  try {
    let res;
    if (p === 'brevo') {
      res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': config.brevoApiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          sender: { name: config.emailFromName, email: config.emailFromAddress },
          to: [{ email: to }],
          subject, htmlContent: html, textContent: text,
        }),
      });
    } else {
      res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.resendApiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: config.emailFrom, to: [to], subject, html, text }),
      });
    }
    if (!res.ok) {
      console.error(`[email:${p}] provider error`, res.status, await res.text());
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[email:${p}] send failed`, err.message);
    return false;
  }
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
