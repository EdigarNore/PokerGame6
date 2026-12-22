'use strict';
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');
const Game = require('./game');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const rooms = new Map();

// Players are never told why a move was wrong, but the server console shows it (handy while testing).
Game.setLogger((line) => console.log(`[${new Date().toLocaleTimeString()}] ${line}`));

// Only the /public folder is served, so server.js and node_modules are never exposed.
app.use(express.static(path.join(__dirname, 'public')));

function generateRoomCode() {
  let code;
  do { code = crypto.randomInt(10000000, 100000000).toString(); } while (rooms.has(code));
  return code;
}

function getRoomInfo(room) {
  return {
    code: room.code,
    capacity: room.capacity,
    players: Array.from(room.players.entries()).map(([id, p]) => ({
      username: p.username,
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
  room.rematchVotes.clear();
  io.to(room.code).emit('game:started', { ...Game.publicState(room.game), startingCard: room.game.discard[0] });
  for (const id of room.game.order) io.to(id).emit('game:private-hand', room.game.hands[id]);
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
  io.to(room.code).emit('game:state', { ...Game.publicState(g), activity: result.activity || null, sounds: result.sounds || [] });
  for (const id of g.order) io.to(id).emit('game:private-hand', g.hands[id]);
  for (const p of result.prompts || []) io.to(p.to).emit(p.event, p.payload);
  if (result.roundOver) io.to(room.code).emit('game:round-over', result.roundOver);
  if (result.over) {
    io.to(room.code).emit('game:over', {
      winner: g.names[result.over.winner] || 'Nobody',
      method: result.over.method,
      detail: result.over.detail || '',
    });
    room.rematchVotes.clear();
    emitRematchUpdate(room);
  }
}

// Run a game action for the calling socket and reply to it.
function act(socket, callback, fn) {
  const room = rooms.get(socket.data.roomCode);
  const reply = typeof callback === 'function' ? callback : () => {};
  if (!room || !room.game) return reply({ success: false, message: 'There is no active game.' });
  const result = fn(room.game);
  if (result.ok || result.penalty || result.activity) broadcast(room, result);
  reply({ success: !!result.ok, penalty: !!result.penalty, message: result.message || '' });
}

function removeFromRoom(socket) {
  const code = socket.data.roomCode;
  const room = rooms.get(code);
  if (!room) return false;
  const player = room.players.get(socket.id);
  room.startingCardVotes.delete(socket.id);
  room.rematchVotes.delete(socket.id);

  if (room.voicePlayers?.delete(socket.id)) {

      socket.to(code).emit("voice:peer-left", {
          id: socket.id
      });

  }

  room.players.delete(socket.id);
  socket.leave(code);
  delete socket.data.roomCode;
  if (room.players.size === 0) { rooms.delete(code); return true; }
  if (room.game && room.game.status === 'over') {
    maybeStartRematch(room);
  } else if (room.game) {
    const result = Game.removePlayer(room.game, socket.id);
    result.activity = result.activity || `${player ? player.username : 'A player'} left the game`;
    broadcast(room, result);
  }
  updateRoom(room);
  return true;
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
    game: null
    };
    room.players.set(socket.id, { username });
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    callback({ success: true, room: getRoomInfo(room) });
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
    room.players.set(socket.id, { username });
    socket.join(code);
    socket.data.roomCode = code;
    callback({ success: true, room: getRoomInfo(room) });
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
    room.startingCardVotes.set(socket.id, cards);
    const votes = [...room.startingCardVotes.values()];
    if (votes.length === room.capacity && votes.every((v) => v === votes[0])) {
      startDealtGame(room, votes[0]);
    }
    updateRoom(room);
    reply({ success: true, message: 'Your vote has been recorded.' });
  });

  socket.on('game:play-card', (data, callback) =>
    act(socket, callback, (g) => Game.playCards(g, socket.id, Array.isArray(data?.cardIds) ? data.cardIds : [], { trend: data?.trend })));
  socket.on('game:rematch', (callback) => {
    const reply = typeof callback === 'function' ? callback : () => {};
    const room = rooms.get(socket.data.roomCode);
    if (!room || !room.game || room.game.status !== 'over') return reply({ success: false, message: 'The game is not over yet.' });
    room.rematchVotes.add(socket.id);
    maybeStartRematch(room);
    reply({ success: true });
  });
  socket.on('game:draw-card', (callback) => act(socket, callback, (g) => Game.drawCards(g, socket.id)));
  socket.on('game:niko-kadi', (callback) => act(socket, callback, (g) => Game.declareNiko(g, socket.id)));
  socket.on('game:demand-respond', (data, callback) => act(socket, callback, (g) => Game.demandRespond(g, socket.id, data)));
  socket.on('game:demand-choose', (data, callback) => act(socket, callback, (g) => Game.demandChoose(g, socket.id, data)));


  // ===============================
  // ROOM VOICE CHAT SIGNALING
  // ===============================

  // A player joins voice chat
  socket.on('voice:join', (callback) => {

    const reply = typeof callback === 'function'
      ? callback
      : () => {};

    const room = rooms.get(socket.data.roomCode);

    if (!room || !room.players.has(socket.id)) {
      return reply({
        success: false,
        message: 'You must be inside a room first.'
      });
    }

    if (!room.voicePlayers) {
      room.voicePlayers = new Set();
    }

    // Get existing voice participants before adding this player
    const existingPeers = [...room.voicePlayers]
      .filter(id => room.players.has(id))
      .map(id => ({
        id,
        username: room.players.get(id).username
      }));

    room.voicePlayers.add(socket.id);

    // Notify existing voice participants
    socket.to(room.code).emit('voice:peer-joined', {
      id: socket.id,
      username: room.players.get(socket.id).username
    });

    reply({
      success: true,
      peers: existingPeers
    });

  });


  // A player leaves voice chat
  socket.on('voice:leave', () => {

    const room = rooms.get(socket.data.roomCode);

    if (!room || !room.voicePlayers) return;

    if (!room.voicePlayers.has(socket.id)) return;

    room.voicePlayers.delete(socket.id);

    socket.to(room.code).emit('voice:peer-left', {
      id: socket.id
    });

  });


  // Forward WebRTC offers, answers and connection candidates
  function relayVoiceEvent(eventName, data) {

    const room = rooms.get(socket.data.roomCode);

    if (!room || !room.voicePlayers) return;

    if (!room.voicePlayers.has(socket.id)) return;

    const targetId = data?.targetId;

    if (typeof targetId !== 'string') return;

    if (!room.voicePlayers.has(targetId)) return;

    if (!room.players.has(targetId)) return;

    const payload = {
      senderId: socket.id
    };

    if (eventName === 'voice:offer' ||
        eventName === 'voice:answer') {

      if (!data.description ||
          typeof data.description !== 'object') return;

      payload.description = data.description;

    } else if (eventName === 'voice:ice-candidate') {

      if (!data.candidate ||
          typeof data.candidate !== 'object') return;

      payload.candidate = data.candidate;

    }

    io.to(targetId).emit(eventName, payload);

  }


  socket.on('voice:offer', data => {
    relayVoiceEvent('voice:offer', data);
  });

  socket.on('voice:answer', data => {
    relayVoiceEvent('voice:answer', data);
  });

  socket.on('voice:ice-candidate', data => {
    relayVoiceEvent('voice:ice-candidate', data);
  });


  socket.on('room:leave', (callback) => {
    const done = removeFromRoom(socket);
    if (typeof callback === 'function') callback({ success: done });
  });
  socket.on('disconnect', () => { removeFromRoom(socket); });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, "0.0.0.0", () => {
    console.log(`Kadi server running on port ${PORT}`);
});
module.exports = { server, io, rooms, broadcast };
