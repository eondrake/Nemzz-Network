'use strict';
const config = require('./config');

/**
 * Sends email through Resend (https://resend.com) when RESEND_API_KEY is set.
 * Without a key, nothing is sent: the link is printed to the server log so an admin can still test the flow.
 * Returns true only if the email provider accepted the message.
 */
async function sendEmail({ to, subject, html, text }) {
  if (!config.resendApiKey) {
    console.log(`[email:not-configured] To: ${to} | ${subject}\n${text}`);
    return false;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.resendApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: config.emailFrom, to: [to], subject, html, text }),
    });
    if (!res.ok) {
      console.error('[email] provider error', res.status, await res.text());
      return false;
    }
    return true;
  } catch (err) {
    console.error('[email] send failed', err.message);
    return false;
  }
}

const emailEnabled = () => !!config.resendApiKey;

function linkTo(hashPath) {
  const base = config.appUrl || '';
  return `${base}/#${hashPath}`;
}

function layout(title, bodyHtml) {
  return `<div style="font-family:Arial,sans-serif;background:#0d0a1a;padding:32px;color:#eee">
    <div style="max-width:520px;margin:auto;background:#17122b;border-radius:16px;padding:28px;border:1px solid #2e2450">
      <h2 style="color:#b69cff;margin-top:0">NEMZZ NETWORK</h2>
      <h3 style="color:#fff">${title}</h3>${bodyHtml}
      <p style="color:#888;font-size:12px;margin-top:28px">If you didn't request this, you can ignore this email.</p>
    </div></div>`;
}

async function sendVerification(email, username, token) {
  const url = linkTo(`/verify?token=${encodeURIComponent(token)}`);
  return sendEmail({
    to: email,
    subject: 'Verify your Nemzz Network account',
    text: `Hi ${username}, verify your account: ${url}`,
    html: layout('Verify your email', `<p>Hi ${username}, welcome aboard!</p>
      <p><a href="${url}" style="display:inline-block;background:#7c4dff;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none">Verify email</a></p>`),
  });
}

async function sendPasswordReset(email, username, token) {
  const url = linkTo(`/reset-password?token=${encodeURIComponent(token)}`);
  return sendEmail({
    to: email,
    subject: 'Reset your Nemzz Network password',
    text: `Hi ${username}, reset your password (valid for 1 hour): ${url}`,
    html: layout('Reset your password', `<p>Hi ${username}, this link is valid for 1 hour.</p>
      <p><a href="${url}" style="display:inline-block;background:#7c4dff;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none">Choose a new password</a></p>`),
  });
}

module.exports = { sendEmail, emailEnabled, sendVerification, sendPasswordReset };
