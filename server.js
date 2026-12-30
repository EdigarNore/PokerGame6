'use strict';
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');
const Game = require('./game');

const app = express();
const server = http.createServer(app);
// A player whose connection drops keeps their seat, hand and turn for this long while the browser reconnects by itself.
const GRACE_MS = Number(process.env.RECONNECT_GRACE_MS) || 60000;

// Patient settings for slow or unstable networks: a late reply is not treated as a dead connection too quickly.
const io = new Server(server, { pingInterval: 10000, pingTimeout: 30000 });
const rooms = new Map();

// Every player has a stable id (it survives reconnecting). Each player also has a private channel, so messages
// for one player reach whichever connection they are using right now.
const toPlayer = (pid) => io.to(`p:${pid}`);

// ---------------------------------------------------------------------------------------------
// Voice chat network settings.
// STUN is always used (it lets most players connect directly). Some networks, especially mobile data with
// carrier-grade NAT, cannot connect directly: those players need a TURN relay. Set ONE of these on your host
// (for example in Render's Environment tab) to turn the relay on:
//   1) TURN_URL (comma separated), TURN_USERNAME, TURN_CREDENTIAL      a TURN server you already have
//   2) TURN_CREDENTIALS_URL                                           a web address that returns the ice servers as JSON,
//        for example Metered: https://YOURAPP.metered.live/api/v1/turn/credentials?apiKey=YOUR_KEY
// The page never contains the passwords; it asks the server for them.
// ---------------------------------------------------------------------------------------------
const STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];
let turnCache = { at: 0, servers: [] };
let turnError = '';

async function loadTurnServers() {
  const servers = [];
  if (process.env.TURN_URL) {
    servers.push({
      urls: process.env.TURN_URL.split(',').map((u) => u.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || '',
    });
  }
  if (process.env.TURN_CREDENTIALS_URL && typeof fetch === 'function') {
    if (Date.now() - turnCache.at < 10 * 60 * 1000 && turnCache.servers.length) {
      servers.push(...turnCache.servers);
    } else {
      try {
        const response = await fetch(process.env.TURN_CREDENTIALS_URL, { signal: AbortSignal.timeout(5000) });
        const list = await response.json();
        const fetched = (Array.isArray(list) ? list : list.iceServers || []).filter((s) => s && s.urls);
                turnCache = { at: Date.now(), servers: fetched };
        turnError = fetched.length ? '' : 'the relay service answered, but returned no servers';
        servers.push(...fetched);
      } catch (error) {
                console.error('Could not load TURN credentials:', error.message);
        turnError = 'could not load the relay settings (' + error.message + ')';
        servers.push(...turnCache.servers);
      }
    }
  }
  return servers;
}

app.get('/api/ice', async (req, res) => {
  const turn = await loadTurnServers();
  res.set('Cache-Control', 'no-store');
  res.json({ iceServers: [...STUN_SERVERS, ...turn], relay: turn.length > 0, relayError: turn.length ? '' : (process.env.TURN_URL || process.env.TURN_CREDENTIALS_URL ? turnError : '') });
});
const pidOf = (socket) => socket.data.playerId;

// Players are never told why a move was wrong, but the server console shows it (handy while testing).
Game.setLogger((line) => console.log(`[${new Date().toLocaleTimeString()}] ${line}`));

// Only the /public folder is served, so server.js and node_modules are never exposed.
app.use(express.static(path.join(__dirname, 'public')));

function newPlayer(username, socket) {
  // publicId is what other players see in voice chat; the seat token (the player id) is never shown to anyone else
  return { username, publicId: crypto.randomBytes(8).toString('hex'), socketId: socket.id, connected: true, disconnectedAt: null, timer: null };
}

function generateRoomCode() {
  let code;
  do { code = crypto.randomInt(10000000, 100000000).toString(); } while (rooms.has(code));
  return code;
}

function msLeft(p) {
  return p.connected ? 0 : Math.max(0, GRACE_MS - (Date.now() - p.disconnectedAt));
}

// Players who lost their connection and are being waited for.
function offlineList(room) {
  return [...room.players.values()].filter((p) => !p.connected).map((p) => ({ username: p.username, msLeft: msLeft(p) }));
}

function getRoomInfo(room) {
  return {
    code: room.code,
    capacity: room.capacity,
    graceMs: GRACE_MS,
    players: Array.from(room.players.entries()).map(([id, p]) => ({
      username: p.username,
      connected: p.connected,
            msLeft: msLeft(p),
      inVoice: !!(room.voicePlayers && room.voicePlayers.has(id)),
      voiceMuted: !!(room.voiceMuted && room.voiceMuted.has(id)),
      startingCardVote: room.startingCardVotes.get(id) || null,
    })),
  };
}
const updateRoom = (room) => io.to(room.code).emit('room:update', getRoomInfo(room));

// ----- play again after a game ends -----
function emitRematchUpdate(room) {
  io.to(room.code).emit('game:rematch-update', {
    voted: [...room.rematchVotes].map((id) => room.players.get(id)?.username).filter(Boolean),
    total: room.players.size,
  });
}

function startDealtGame(room, startingCards) {
  const players = [...room.players.entries()].map(([id, p]) => ({ id, username: p.username }));
  room.game = Game.startGame(players, startingCards);
  room.lastOver = null;
  room.rematchVotes.clear();
  io.to(room.code).emit('game:started', { ...Game.publicState(room.game), startingCard: room.game.discard[0] });
  for (const id of room.game.order) toPlayer(id).emit('game:private-hand', room.game.hands[id]);
}

// Everyone still in the room (at least two) has chosen to play again: deal a new game.
function maybeStartRematch(room) {
  if (!room.game || room.game.status !== 'over') return false;
  if (room.players.size >= 2 && [...room.players.keys()].every((id) => room.rematchVotes.has(id))) {
    startDealtGame(room, room.game.startingCards);
    return true;
  }
  emitRematchUpdate(room);
  return false;
}

// Send the public table state, every player's private hand, and any follow-up prompts.
function broadcast(room, result = {}) {
  const g = room.game;
  if (!g) return;
  if (result.shuffled) io.to(room.code).emit('game:shuffle-start');
  io.to(room.code).emit('game:state', { ...Game.publicState(g), activity: result.activity || null, sounds: result.sounds || [], offline: offlineList(room) });
  for (const id of g.order) toPlayer(id).emit('game:private-hand', g.hands[id]);
  for (const p of result.prompts || []) toPlayer(p.to).emit(p.event, p.payload);
  if (result.roundOver) io.to(room.code).emit('game:round-over', result.roundOver);
  if (result.over) {
    room.lastOver = {
      winner: g.names[result.over.winner] || 'Nobody',
      method: result.over.method,
      detail: result.over.detail || '',
    };
    io.to(room.code).emit('game:over', room.lastOver);
    room.rematchVotes.clear();
    emitRematchUpdate(room);
  }
}

// Run a game action for the calling socket and reply to it.
function act(socket, callback, fn) {
  const room = rooms.get(socket.data.roomCode);
  const reply = typeof callback === 'function' ? callback : () => {};
  if (!room || !room.game) return reply({ success: false, message: 'There is no active game.' });
  const result = fn(room.game, pidOf(socket));
  if (result.ok || result.penalty || result.activity) broadcast(room, result);
  reply({ success: !!result.ok, penalty: !!result.penalty, message: result.message || '' });
}

// Take a player out of a room for good (they chose to leave, or their reconnect time ran out).
function removePlayer(room, pid, why) {
  const player = room.players.get(pid);
  if (!player) return;
  clearTimeout(player.timer);
  room.startingCardVotes.delete(pid);
  room.rematchVotes.delete(pid);
  room.voiceMuted?.delete(pid);
    room.voiceSeq?.delete(pid);
  if (room.voicePlayers?.delete(pid)) io.to(room.code).emit('voice:peer-left', { id: player.publicId });
  room.players.delete(pid);
  if (room.players.size === 0) { rooms.delete(room.code); return; }
  if (room.game && room.game.status === 'over') {
    maybeStartRematch(room);
  } else if (room.game) {
    const result = Game.removePlayer(room.game, pid);
    result.activity = why ? `${player.username} ${why}` : (result.activity || `${player.username} left the game`);
    broadcast(room, result);
  }
  updateRoom(room);
}

// The player pressed Leave: leave straight away.
function removeFromRoom(socket) {
  const room = rooms.get(socket.data.roomCode);
  const pid = pidOf(socket);
  if (!room || !room.players.has(pid)) return false;
  socket.leave(room.code);
  socket.leave(`p:${pid}`);
  delete socket.data.roomCode;
  delete socket.data.playerId;
  removePlayer(room, pid);
  return true;
}

// The connection dropped (weak signal, switching networks, closed laptop, ...): keep the seat and wait.
function markDisconnected(socket) {
  const room = rooms.get(socket.data.roomCode);
  const pid = pidOf(socket);
  const player = room && room.players.get(pid);
  if (!player || player.socketId !== socket.id) return;    // a newer connection already took over
  player.connected = false;
  player.disconnectedAt = Date.now();
  clearTimeout(player.timer);
  player.timer = setTimeout(() => {
    if (room.players.get(pid) === player && !player.connected) {
      removePlayer(room, pid, `was removed after being offline for over ${Math.round(GRACE_MS / 1000)} seconds`);
    }
  }, GRACE_MS);
  if (player.timer.unref) player.timer.unref();
  // their voice connection is dead too; they rejoin voice when they are back
  if (room.voicePlayers?.delete(pid)) {
        room.voiceMuted?.delete(pid);
    room.voiceSeq?.delete(pid);
    io.to(room.code).emit('voice:peer-left', { id: player.publicId });
  }
  if (room.game) broadcast(room, { activity: `${player.username} lost connection. Waiting up to ${Math.round(GRACE_MS / 1000)} seconds for them to come back` });
  updateRoom(room);
}

io.on('connection', (socket) => {
  socket.on('room:create', (data, callback) => {
    if (typeof callback !== 'function') return;
    if (socket.data.roomCode) return callback({ success: false, message: 'You are already inside a room.' });
    const username = String(data?.username || '').trim();
    const capacity = Number(data?.capacity);
    if (!username || username.length > 20) return callback({ success: false, message: 'Enter a username between 1 and 20 characters.' });
    if (!Number.isInteger(capacity) || capacity < 2 || capacity > 6) return callback({ success: false, message: 'Room capacity must be between 2 and 6 players.' });
    const code = generateRoomCode();
    const room = {
    code,
    capacity,
    players: new Map(),
    startingCardVotes: new Map(),
    rematchVotes: new Set(),
        voicePlayers: new Set(),
        voiceMuted: new Set(),
    voiceSeq: new Map(),
    voiceCounter: 0,
    game: null
    };
    const playerId = crypto.randomUUID();
    room.players.set(playerId, newPlayer(username, socket));
    rooms.set(code, room);
    socket.join(code);
    socket.join(`p:${playerId}`);
    socket.data.roomCode = code;
    socket.data.playerId = playerId;
    callback({ success: true, room: getRoomInfo(room), playerId });
    updateRoom(room);
  });

  socket.on('room:join', (data, callback) => {
    if (typeof callback !== 'function') return;
    if (socket.data.roomCode) return callback({ success: false, message: 'You are already inside a room.' });
    const code = String(data?.code || '').trim();
    const username = String(data?.username || '').trim();
    if (!/^\d{8}$/.test(code)) return callback({ success: false, message: 'Enter a valid 8-digit room code.' });
    if (!username || username.length > 20) return callback({ success: false, message: 'Enter a username between 1 and 20 characters.' });
    const room = rooms.get(code);
    if (!room) return callback({ success: false, message: 'Room not found. Please check the code.' });
    if (room.game) return callback({ success: false, message: 'That game has already started.' });
    if (room.players.size >= room.capacity) return callback({ success: false, message: 'This room is already full.' });
    if ([...room.players.values()].some((p) => p.username.toLowerCase() === username.toLowerCase())) {
      return callback({ success: false, message: 'That username is already taken in this room.' });
    }
    const playerId = crypto.randomUUID();
    room.players.set(playerId, newPlayer(username, socket));
    socket.join(code);
    socket.join(`p:${playerId}`);
    socket.data.roomCode = code;
    socket.data.playerId = playerId;
    callback({ success: true, room: getRoomInfo(room), playerId });
    updateRoom(room);
  });

  // The browser lost its connection (or the page was refreshed) and is back: give the player their seat again.
  socket.on('room:rejoin', (data, callback) => {
    const reply = typeof callback === 'function' ? callback : () => {};
    const code = String(data?.code || '').trim();
    const pid = String(data?.playerId || '');
    const room = rooms.get(code);
    const player = room && room.players.get(pid);
    if (!room || !player) {
      return reply({ success: false, message: 'Your seat is no longer available. The room closed, or you were offline for too long.' });
    }
    // another connection (for example a second tab) was still holding this seat: it steps aside
    if (player.socketId && player.socketId !== socket.id) {
      const old = io.sockets.sockets.get(player.socketId);
      if (old) {
        old.leave(room.code);
        old.leave(`p:${pid}`);
        delete old.data.roomCode;
        delete old.data.playerId;
        old.emit('session:replaced');
      }
    }
    clearTimeout(player.timer);
    player.connected = true;
    player.disconnectedAt = null;
    player.socketId = socket.id;
    socket.data.roomCode = room.code;
    socket.data.playerId = pid;
    socket.join(room.code);
    socket.join(`p:${pid}`);
    reply({ success: true, room: getRoomInfo(room), username: player.username, playerId: pid, inGame: !!room.game });
    if (room.game) {
      broadcast(room, { activity: `${player.username} is back online` });
      const prompt = Game.promptFor(room.game, pid);
      if (prompt) socket.emit(prompt.event, prompt.payload);
      if (room.game.status === 'over' && room.lastOver) {
        socket.emit('game:over', room.lastOver);
        emitRematchUpdate(room);
      }
    }
    updateRoom(room);
  });

  // Every player in a full room (2 to 6) votes on the starting hand size; the game starts when all agree.
  socket.on('room:vote-starting-cards', (data, callback) => {
    const reply = typeof callback === 'function' ? callback : () => {};
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.players.size !== room.capacity) {
      return reply({ success: false, message: 'Voting opens once the room is full.' });
    }
    if (room.game) return reply({ success: false, message: 'The game has already started.' });
    const cards = Number(data?.cards);
    if (!Number.isInteger(cards) || cards < 3 || cards > 6) return reply({ success: false, message: 'Choose between 3 and 6 cards.' });
    room.startingCardVotes.set(pidOf(socket), cards);
    const votes = [...room.startingCardVotes.values()];
    if (votes.length === room.capacity && votes.every((v) => v === votes[0])) {
      startDealtGame(room, votes[0]);
    }
    updateRoom(room);
    reply({ success: true, message: 'Your vote has been recorded.' });
  });

  socket.on('game:play-card', (data, callback) =>
    act(socket, callback, (g, pid) => Game.playCards(g, pid, Array.isArray(data?.cardIds) ? data.cardIds : [], { trend: data?.trend })));
  socket.on('game:rematch', (callback) => {
    const reply = typeof callback === 'function' ? callback : () => {};
    const room = rooms.get(socket.data.roomCode);
    if (!room || !room.game || room.game.status !== 'over') return reply({ success: false, message: 'The game is not over yet.' });
    room.rematchVotes.add(pidOf(socket));
    maybeStartRematch(room);
    reply({ success: true });
  });
  socket.on('game:draw-card', (callback) => act(socket, callback, (g, pid) => Game.drawCards(g, pid)));
  socket.on('game:niko-kadi', (callback) => act(socket, callback, (g, pid) => Game.declareNiko(g, pid)));
  socket.on('game:demand-respond', (data, callback) => act(socket, callback, (g, pid) => Game.demandRespond(g, pid, data)));
  socket.on('game:demand-choose', (data, callback) => act(socket, callback, (g, pid) => Game.demandChoose(g, pid, data)));


  // ===============================
  // ROOM VOICE CHAT SIGNALING
  // ===============================

  // ---------------------------------------------------------------------------------------------
  // Voice chat signalling. Players are known to each other by a PUBLIC voice id (never the secret seat token).
  // Every voice join gets an increasing number (seq): the player who joined later always starts the connection.
  // ---------------------------------------------------------------------------------------------
  const publicIdOf = (room, pid) => (room.players.get(pid) || {}).publicId;
  const pidByPublicId = (room, publicId) => {
    for (const [pid, p] of room.players) if (p.publicId === publicId) return pid;
    return null;
  };
  const voiceRoom = () => {
    const room = rooms.get(socket.data.roomCode);
    return room && room.players.has(pidOf(socket)) ? room : null;
  };
  // everyone currently in voice except one player, as the pages need to see them
  function voiceRoster(room, exceptPid) {
    return [...room.voicePlayers]
      .filter((id) => id !== exceptPid && room.players.has(id))
      .map((id) => ({
        id: publicIdOf(room, id),
        username: room.players.get(id).username,
        muted: !!(room.voiceMuted && room.voiceMuted.has(id)),
        seq: (room.voiceSeq && room.voiceSeq.get(id)) || 0,
      }));
  }

  // A player joins voice chat
  socket.on('voice:join', (callback) => {

    const reply = typeof callback === 'function' ? callback : () => {};
    const room = voiceRoom();

    if (!room) return reply({ success: false, message: 'You must be in a room to join voice chat' });

    const me = pidOf(socket);
    const myPublicId = publicIdOf(room, me);

    if (!room.voicePlayers) room.voicePlayers = new Set();
    if (!room.voiceMuted) room.voiceMuted = new Set();
    if (!room.voiceSeq) room.voiceSeq = new Map();

    // Already marked as in voice (a second tap, or an old session): start clean so nobody keeps a dead connection
    if (room.voicePlayers.has(me)) {
      room.voicePlayers.delete(me);
      room.voiceMuted.delete(me);
      socket.to(room.code).emit('voice:peer-left', { id: myPublicId });
    }

    const existingPeers = voiceRoster(room, me);

    room.voicePlayers.add(me);
    const seq = ++room.voiceCounter;
    room.voiceSeq.set(me, seq);

    socket.to(room.code).emit('voice:peer-joined', {
      id: myPublicId,
      username: room.players.get(me).username,
      muted: false,
      seq,
    });

    reply({ success: true, self: myPublicId, seq, peers: existingPeers });

    // everyone can now see who is in voice chat (and who is muted)
    updateRoom(room);
  });

  // The page asks "who is really in voice right now?" so it can repair a missed message or drop a ghost connection
  socket.on('voice:peers', (callback) => {

    const reply = typeof callback === 'function' ? callback : () => {};
    const room = voiceRoom();
    const me = pidOf(socket);

    if (!room || !room.voicePlayers || !room.voicePlayers.has(me)) return reply({ success: false });

    reply({ success: true, self: publicIdOf(room, me), seq: room.voiceSeq.get(me) || 0, peers: voiceRoster(room, me) });
  });

  // A player leaves voice chat
  socket.on('voice:leave', () => {

    const room = voiceRoom();
    const me = pidOf(socket);

    if (!room || !room.voicePlayers || !room.voicePlayers.has(me)) return;

    room.voicePlayers.delete(me);
    if (room.voiceMuted) room.voiceMuted.delete(me);
    if (room.voiceSeq) room.voiceSeq.delete(me);

    socket.to(room.code).emit('voice:peer-left', { id: publicIdOf(room, me) });

    updateRoom(room);
  });

  // A player mutes or unmutes their microphone: everyone gets to see it, so nobody wonders why they cannot hear them
  socket.on('voice:state', (data) => {

    const room = voiceRoom();
    const me = pidOf(socket);

    if (!room || !room.voicePlayers || !room.voicePlayers.has(me)) return;

    if (!room.voiceMuted) room.voiceMuted = new Set();

    if (data && data.muted) room.voiceMuted.add(me);
    else room.voiceMuted.delete(me);

    updateRoom(room);
  });

  // Forward WebRTC offers, answers and connection candidates
  function relayVoiceEvent(eventName, data) {

    const room = voiceRoom();
    const me = pidOf(socket);

    if (!room || !room.voicePlayers || !room.voicePlayers.has(me)) return;

    if (typeof data?.targetId !== 'string') return;

    const targetPid = pidByPublicId(room, data.targetId);

    if (!targetPid || !room.voicePlayers.has(targetPid)) return;

    const payload = { senderId: publicIdOf(room, me) };

    if (eventName === 'voice:offer' || eventName === 'voice:answer') {
      if (!data.description || typeof data.description !== 'object') return;
      payload.description = data.description;
    } else if (eventName === 'voice:ice-candidate') {
      if (!data.candidate || typeof data.candidate !== 'object') return;
      payload.candidate = data.candidate;
    }

    toPlayer(targetPid).emit(eventName, payload);
  }

  socket.on('voice:offer', (data) => relayVoiceEvent('voice:offer', data));
  socket.on('voice:answer', (data) => relayVoiceEvent('voice:answer', data));
  socket.on('voice:ice-candidate', (data) => relayVoiceEvent('voice:ice-candidate', data));


  socket.on('room:leave', (callback) => {
    const done = removeFromRoom(socket);
    if (typeof callback === 'function') callback({ success: done });
  });
  socket.on('disconnect', () => { markDisconnected(socket); });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, "0.0.0.0", () => {
    console.log(`Kadi server running on port ${PORT}`);
});
module.exports = { server, io, rooms, broadcast, GRACE_MS };
