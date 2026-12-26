// Voice chat server tests: shared mute state, safe joining, and the connection settings (STUN / TURN relay).
process.env.PORT = process.env.PORT || '3320';
const assert = require('assert');
const http = require('http');
const { io } = require('socket.io-client');
const { server, rooms } = require('./server.js');
const URL = `http://localhost:${process.env.PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise((r) => {
  const t = setTimeout(() => r({ success: false, message: 'TIMEOUT ' + ev }), 3000);
  const cb = (x) => { clearTimeout(t); r(x); };
  data === undefined ? s.emit(ev, cb) : s.emit(ev, data, cb);
});
const open = () => new Promise((resolve) => { const s = io(URL, { reconnection: false, forceNew: true }); s.on('connect', () => resolve(s)); });
const track = (s) => { s.log = {}; s.onAny((ev, d) => { (s.log[ev] = s.log[ev] || []).push(d); }); return s; };
const last = (s, ev) => (s.log[ev] || []).slice(-1)[0];
let n = 0; const ok = (m) => { n++; console.log('ok -', m); };

(async () => {
  await wait(300);

  // ---- connection settings ----
  delete process.env.TURN_URL; delete process.env.TURN_CREDENTIALS_URL;
  let ice = await (await fetch(`${URL}/api/ice`)).json();
  assert.strictEqual(ice.relay, false); assert(ice.iceServers.every((s) => String(s.urls).startsWith('stun:')));
  ok('without a relay configured, the settings contain STUN only and say so');

  process.env.TURN_URL = 'turn:relay.example.com:3478, turns:relay.example.com:443?transport=tcp';
  process.env.TURN_USERNAME = 'user1'; process.env.TURN_CREDENTIAL = 'pass1';
  ice = await (await fetch(`${URL}/api/ice`)).json();
  const turn = ice.iceServers.find((s) => [].concat(s.urls).some((u) => u.startsWith('turn')));
  assert(ice.relay === true && turn.urls.length === 2 && turn.username === 'user1' && turn.credential === 'pass1');
  ok('TURN_URL / TURN_USERNAME / TURN_CREDENTIAL add a relay (two addresses, with the login)');
  delete process.env.TURN_URL;

  const credsServer = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify([{ urls: 'turn:fromservice.example.com:3478', username: 'u', credential: 'c' }])); }).listen(3321);
  process.env.TURN_CREDENTIALS_URL = 'http://127.0.0.1:3321/x';
  ice = await (await fetch(`${URL}/api/ice`)).json();
  assert(ice.relay === true && ice.iceServers.some((s) => String(s.urls).includes('fromservice.example.com')));
  credsServer.close(); delete process.env.TURN_CREDENTIALS_URL;
  ok('TURN_CREDENTIALS_URL (for example Metered) is fetched by the server, so keys never reach the page');

  // ---- a room of three ----
  const mk = async (name, code) => {
    const s = track(await open());
    const r = code ? await emit(s, 'room:join', { code, username: name }) : await emit(s, 'room:create', { username: name, capacity: 3 });
    assert(r.success, r.message); s.pid = r.playerId; s.code = r.room.code; return s;
  };
  const A = await mk('Amina'); const B = await mk('Baraka', A.code); const C = await mk('Chebet', A.code);

  const ja = await emit(A, 'voice:join'); assert(ja.success && ja.peers.length === 0);
  const jb = await emit(B, 'voice:join'); assert(jb.peers.length === 1 && jb.peers[0].id === A.pid);
  await wait(150);
  const roster = last(C, 'room:update').players;
  assert(roster.find((p) => p.username === 'Amina').inVoice && roster.find((p) => p.username === 'Baraka').inVoice && !roster.find((p) => p.username === 'Chebet').inVoice);
  ok('everyone in the room can see who is in voice chat (even before they join it themselves)');

  await emit(B, 'voice:state', { muted: true }); await wait(150);
  assert.strictEqual(last(A, 'room:update').players.find((p) => p.username === 'Baraka').voiceMuted, true);
  const jc = await emit(C, 'voice:join');
  assert(jc.peers.length === 2 && jc.peers.find((p) => p.id === B.pid).muted === true && jc.peers.find((p) => p.id === A.pid).muted === false);
  ok('mute state is shared with everyone and given to players who join later');

  // ---- joining twice must not poison the mesh ----
  const peersBefore = (A.log['voice:peer-joined'] || []).length;
  const again = await emit(C, 'voice:join');
  assert(again.success && again.peers.length === 2 && !again.peers.some((p) => p.id === C.pid), 'never lists yourself as a peer');
  await wait(150);
  assert((A.log['voice:peer-left'] || []).some((p) => p.id === C.pid), 'others are told to drop the old connection first');
  assert((A.log['voice:peer-joined'] || []).length === peersBefore + 1, 'then told about the fresh join exactly once');
  ok('joining voice a second time starts clean (no connection to yourself, old connections dropped)');

  // ---- leaving clears the mute flag ----
  await emit(B, 'voice:leave'); await wait(150);
  const b = last(A, 'room:update').players.find((p) => p.username === 'Baraka');
  assert(!b.inVoice && !b.voiceMuted);
  ok('leaving voice clears the player from the voice roster');

  [A, B, C].forEach((s) => s.close());
  console.log(`\n${n} voice server tests passed`);
  server.close(); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
