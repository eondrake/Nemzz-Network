'use strict';
/**
 * Voice and video calls between two people in a private conversation (WebRTC).
 * The server only rings, relays the connection setup ("signals") and logs the call in the chat.
 * The sound and video go directly between the two browsers (peer to peer), so they never pass through Render.
 */
const crypto = require('crypto');
const db = require('./db');
const { emitToUser, emitToUsers } = require('./notify');
const { assertCanMessage } = require('./social');
const { hit } = require('./util');

const RING_MS = 40_000;
const calls = new Map();     // callId -> call
const busy = new Map();      // userId -> callId
let io = null;

const ack = (fn, payload) => { if (typeof fn === 'function') fn(payload); };
const dur = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

async function logCall(call, text) {
  try {
    const row = await db.tx(async (c) => {
      const r = (await c.query('INSERT INTO messages (conversation_id, sender_id, body) VALUES ($1, $2, $3) RETURNING *', [call.convId, call.callerId, text])).rows[0];
      await c.query('UPDATE conversations SET last_message_at = NOW() WHERE id = $1', [call.convId]);
      return r;
    });
    const message = { id: row.id, conversationId: row.conversation_id, senderId: row.sender_id, body: row.body, createdAt: row.created_at, deleted: false, call: true };
    emitToUsers([call.callerId, call.calleeId], 'dm:new', { message, sender: call.callerInfo });
  } catch (err) { console.error('[calls] log failed', err.message); }
}

function end(call, reason) {
  if (!calls.has(call.id)) return;
  calls.delete(call.id); clearTimeout(call.timer);
  if (busy.get(call.callerId) === call.id) busy.delete(call.callerId);
  if (busy.get(call.calleeId) === call.id) busy.delete(call.calleeId);
  emitToUsers([call.callerId, call.calleeId], 'call:ended', { callId: call.id, reason });
  const kind = call.video ? 'video call' : 'voice call';
  if (call.state === 'active') logCall(call, `📞 ${call.video ? 'Video' : 'Voice'} call · ${dur(Date.now() - call.startedAt)}`);
  else if (reason === 'declined') logCall(call, `📞 Declined ${kind}`);
  else logCall(call, `📞 Missed ${kind}`);
}

function register(ioServer, socket, user) {
  io = ioServer;
  socket.on('call:start', async (p, cb) => {
    try {
      if (!hit(`callstart:${user.id}`, 8, 60_000)) return ack(cb, { ok: false, error: 'You are calling too often. Wait a minute.' });
      const convId = Number(p && p.conversationId);
      if (!Number.isInteger(convId) || convId < 1) return ack(cb, { ok: false, error: 'Bad request' });
      const m = await db.one(`SELECT (SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND user_id <> $2 LIMIT 1) AS other_id
        FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, [convId, user.id]);
      if (!m || !m.other_id) return ack(cb, { ok: false, error: 'Conversation not found.' });
      await assertCanMessage(user.id, m.other_id);
      if (busy.has(user.id)) return ack(cb, { ok: false, error: 'You are already in a call.' });
      if (busy.has(m.other_id)) return ack(cb, { ok: false, error: 'They are in another call right now.' });
      const sockets = await io.in('user:' + m.other_id).fetchSockets();
      if (!sockets.length) return ack(cb, { ok: false, error: 'They are offline. Send a message instead.' });
      const callerInfo = { id: user.id, username: user.username, displayName: user.display_name || user.username, avatarUrl: user.avatar_url, avatarPreset: user.avatar_preset };
      const call = { id: crypto.randomBytes(9).toString('base64url'), convId, callerId: user.id, calleeId: m.other_id, video: !!(p && p.video), callerSocket: socket.id, calleeSocket: null, state: 'ringing', callerInfo };
      calls.set(call.id, call); busy.set(user.id, call.id); busy.set(m.other_id, call.id);
      call.timer = setTimeout(() => end(call, 'missed'), RING_MS);
      emitToUser(m.other_id, 'call:incoming', { callId: call.id, conversationId: convId, video: call.video, from: callerInfo });
      ack(cb, { ok: true, callId: call.id, calleeId: m.other_id });
    } catch (err) { ack(cb, { ok: false, error: err.status ? err.message : 'Could not start the call.' }); }
  });
  const mine = (p) => { const c = calls.get(String(p && p.callId)); return c && (c.callerId === user.id || c.calleeId === user.id) ? c : null; };
  socket.on('call:accept', (p, cb) => {
    const c = mine(p); if (!c || c.calleeId !== user.id || c.state !== 'ringing') return ack(cb, { ok: false, error: 'This call has ended.' });
    c.state = 'active'; c.startedAt = Date.now(); c.calleeSocket = socket.id; clearTimeout(c.timer);
    io.to(c.callerSocket).emit('call:accepted', { callId: c.id });
    socket.to('user:' + user.id).emit('call:taken', { callId: c.id }); // other tabs stop ringing
    ack(cb, { ok: true });
  });
  socket.on('call:decline', (p) => { const c = mine(p); if (c && c.state === 'ringing') end(c, c.calleeId === user.id ? 'declined' : 'cancelled'); });
  socket.on('call:end', (p) => { const c = mine(p); if (c) end(c, c.state === 'ringing' ? (c.callerId === user.id ? 'cancelled' : 'declined') : 'ended'); });
  socket.on('call:signal', (p) => {
    if (!hit(`callsig:${socket.id}`, 400, 10_000)) return;
    const c = mine(p); if (!c || c.state !== 'active') return;
    const data = p.data; if (!data || typeof data !== 'object' || JSON.stringify(data).length > 20_000) return;
    const to = socket.id === c.callerSocket ? c.calleeSocket : socket.id === c.calleeSocket ? c.callerSocket : null;
    if (to) io.to(to).emit('call:signal', { callId: c.id, data });
  });
  socket.on('call:state', (p) => {
    const c = mine(p); if (!c || c.state !== 'active') return;
    const to = socket.id === c.callerSocket ? c.calleeSocket : c.callerSocket;
    if (to) io.to(to).emit('call:state', { callId: c.id, mic: !!p.mic, cam: !!p.cam });
  });
  socket.on('disconnect', () => {
    for (const c of [...calls.values()]) if (c.callerSocket === socket.id || c.calleeSocket === socket.id) end(c, c.state === 'ringing' ? 'cancelled' : 'ended');
  });
}

module.exports = { register, _calls: calls };
