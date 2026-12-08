/*!
 * Nemzz Network Game SDK v1
 * --------------------------------------------------------------
 * Add this file to YOUR GAME (not to the Nemzz website). When the game runs inside
 * Nemzz Network, it can read the logged-in player, see who is in the multiplayer room,
 * and send real-time messages to the other players through the Nemzz server.
 *
 *   <script src="nemzz-sdk.js"></script>
 *   <script>
 *     Nemzz.ready().then(({ user, room, inNemzz }) => {
 *       if (!inNemzz) return startSinglePlayer();
 *       Nemzz.on('move', (data, from) => moveOtherPlayer(from.id, data));
 *       Nemzz.onRoomChange((room) => updateLobby(room.players));
 *       setInterval(() => Nemzz.send('move', { x: me.x, y: me.y }), 100);
 *     });
 *   </script>
 *
 * Limits enforced by the server: 60 messages per second per player, 16 KB per message,
 * event names of 1–40 letters, numbers, _ : . or -. Only members of the room receive messages.
 */
(function (global) {
  'use strict';
  var handlers = {}; var roomHandlers = []; var connHandlers = []; var pending = {};
  var state = { user: null, room: null, game: null, connected: false, inNemzz: false };
  var parentOrigin = '*';
  var reqId = 0; var readyResolve; var readyPromise = new Promise(function (r) { readyResolve = r; });
  var inFrame = global.parent && global.parent !== global;

  function post(msg) { if (inFrame) global.parent.postMessage(msg, parentOrigin); }

  global.addEventListener('message', function (e) {
    if (e.source !== global.parent) return;
    var m = e.data;
    if (!m || typeof m !== 'object' || typeof m.type !== 'string' || m.type.indexOf('nemzz:') !== 0) return;
    if (m.type === 'nemzz:init') {
      parentOrigin = e.origin; // lock to the Nemzz site that embedded us
      state.user = m.user; state.room = m.room; state.game = m.game; state.connected = !!m.connected; state.inNemzz = true;
      readyResolve({ user: state.user, room: state.room, game: state.game, inNemzz: true });
    } else if (e.origin !== parentOrigin) {
      return;
    } else if (m.type === 'nemzz:message') {
      (handlers[m.event] || []).concat(handlers['*'] || []).forEach(function (fn) { try { fn(m.data, m.from, m.event); } catch (err) { console.error(err); } });
    } else if (m.type === 'nemzz:room') {
      state.room = m.room; roomHandlers.forEach(function (fn) { fn(m.room); });
    } else if (m.type === 'nemzz:connection') {
      state.connected = m.connected; connHandlers.forEach(function (fn) { fn(m.connected); });
    } else if ((m.type === 'nemzz:ack' || m.type === 'nemzz:error') && pending[m.requestId]) {
      pending[m.requestId](m); delete pending[m.requestId];
    }
  });

  var Nemzz = {
    /** Resolves with { user, room, game, inNemzz }. Outside Nemzz it resolves with inNemzz:false after 1.5 s. */
    ready: function () {
      post({ type: 'nemzz:hello' });
      setTimeout(function () { if (!state.inNemzz) readyResolve({ user: null, room: null, game: null, inNemzz: false }); }, 1500);
      return readyPromise;
    },
    /** Listen for an event from other players. Use '*' to receive every event. */
    on: function (event, fn) { (handlers[event] = handlers[event] || []).push(fn); },
    off: function (event, fn) { handlers[event] = (handlers[event] || []).filter(function (f) { return f !== fn; }); },
    /** Send an event to everyone else in the room (or one player with toUserId). Returns a Promise with { ok, error }. */
    send: function (event, data, toUserId) {
      var id = 'r' + (++reqId);
      return new Promise(function (resolve) {
        pending[id] = resolve;
        post({ type: 'nemzz:send', event: event, data: data, to: toUserId || undefined, requestId: id });
        setTimeout(function () { if (pending[id]) { delete pending[id]; resolve({ ok: false, error: 'timeout' }); } }, 8000);
      });
    },
    onRoomChange: function (fn) { roomHandlers.push(fn); },
    onConnectionChange: function (fn) { connHandlers.push(fn); },
    getRoom: function () { post({ type: 'nemzz:getRoom' }); return state.room; },
    get user() { return state.user; },
    get room() { return state.room; },
    get isHost() { return !!(state.room && state.user && state.room.hostId === state.user.id); },
    get connected() { return state.connected; },
  };
  global.Nemzz = Nemzz;
})(window);
