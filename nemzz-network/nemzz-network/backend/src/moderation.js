'use strict';
const { bad, HttpError } = require('./util');

/**
 * Basic automatic chat moderation:
 *  - masks blocked words (base list + BLOCKED_WORDS env, comma-separated)
 *  - collapses long character spam
 *  - rejects duplicate messages sent in quick succession
 *  - limits links in public chat
 * Human moderation (reports, mutes, deletions, suspensions) handles everything else.
 */
const BASE_WORDS = [
  'fuck', 'fucker', 'fucking', 'motherfucker', 'shit', 'bitch', 'cunt', 'asshole', 'bastard', 'dickhead',
  'pussy', 'slut', 'whore', 'faggot', 'fag', 'nigger', 'nigga', 'retard', 'kys',
];
const extra = (process.env.BLOCKED_WORDS || '').split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);
const WORDS = [...new Set([...BASE_WORDS, ...extra])];

const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i' };
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WORD_RE = new RegExp(`(^|[^a-z])(${WORDS.map(escapeRe).join('|')})(?=$|[^a-z])`, 'gi');

function maskProfanity(text) {
  // Normalise common leetspeak on a copy, find the matches, then mask the same positions in the original.
  const normal = text.toLowerCase().replace(/[013457@$!]/g, (c) => LEET[c] || c);
  const chars = text.split('');
  let m;
  WORD_RE.lastIndex = 0;
  while ((m = WORD_RE.exec(normal)) !== null) {
    const start = m.index + m[1].length;
    for (let i = start + 1; i < start + m[2].length; i++) chars[i] = '*';
  }
  return chars.join('');
}

const lastMessages = new Map(); // userId -> { body, at }
setInterval(() => {
  const cutoff = Date.now() - 60_000;
  for (const [k, v] of lastMessages) if (v.at < cutoff) lastMessages.delete(k);
}, 60_000).unref();

/**
 * Clean a chat message. scope = 'public' applies stricter link rules.
 * Returns the cleaned text or throws a 400 / 429.
 */
function cleanMessage(raw, { userId, max = 1000, scope = 'public' } = {}) {
  if (typeof raw !== 'string') throw bad('Message must be text.');
  let text = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  text = text.replace(/\n{3,}/g, '\n\n');
  text = text.replace(/(.)\1{9,}/g, (s, c) => c.repeat(10));
  if (!text) throw bad('Message cannot be empty.');
  if (text.length > max) throw bad(`Message is too long (max ${max} characters).`);
  if (scope === 'public') {
    const links = (text.match(/https?:\/\//gi) || []).length;
    if (links > 2) throw bad('Too many links in one message.');
  }
  if (userId) {
    const key = `${scope}:${userId}`;
    const prev = lastMessages.get(key);
    if (prev && prev.body === text && Date.now() - prev.at < 15_000) {
      throw new HttpError(429, 'Please do not repeat the same message.', 'duplicate');
    }
    lastMessages.set(key, { body: text, at: Date.now() });
  }
  return maskProfanity(text);
}

module.exports = { cleanMessage, maskProfanity };
