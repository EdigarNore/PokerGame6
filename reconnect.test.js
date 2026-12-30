// Network-drop tests: players keep their seat while reconnecting, and are removed only after the grace time.
process.env.PORT = process.env.PORT || '3220';
process.env.RECONNECT_GRACE_MS = '1500';
const assert = require('assert');
const { io } = require('socket.io-client');
const { server, rooms, GRACE_MS } = require('./server.js');
const URL = `http://localhost:${process.env.PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise((r) => {
  const t = setTimeout(() => r({ success: false, message: 'TIMEOUT ' + ev }), 3000);
  const cb = (x) => { clearTimeout(t); r(x); };
  data === undefined ? s.emit(ev, cb) : s.emit(ev, data, cb);
});
const open = () => new Promise((resolve) => { const s = io(URL, { reconnection: false, forceNew: true }); s.on('connect', () => resolve(s)); });
// remember everything a socket receives
const track = (s) => { s.log = {}; s.onAny((ev, d) => { (s.log[ev] = s.log[ev] || []).push(d); }); return s; };
const last = (s, ev) => (s.log[ev] || []).slice(-1)[0];

let n = 0; const ok = (m) => { n++; console.log('ok -', m); };

async function startGame(names, cards = 5) {
  const socks = [];
  const info = [];
  for (let i = 0; i < names.length; i++) {
    const s = track(await open()); socks.push(s);
    const r = i === 0 ? await emit(s, 'room:create', { username: names[i], capacity: names.length })
                      : await emit(s, 'room:join', { code: info[0].code, username: names[i] });
    assert(r.success, r.message);
    info.push({ playerId: r.playerId, code: r.room.code, name: names[i] });
  }
  for (const s of socks) await emit(s, 'room:vote-starting-cards', { cards });
  await wait(250);
  return { socks, info };
}

(async () => {
  await wait(300);
  assert.strictEqual(GRACE_MS, 1500);

  // ---------- 1. a dropped player keeps seat and hand, and is put back ----------
  {
    const { socks, info } = await startGame(['Amina', 'Baraka', 'Chebet']);
    const handBefore = JSON.stringify(last(socks[1], 'game:private-hand'));
    assert(handBefore && last(socks[1], 'game:private-hand').length === 5);
    socks[1].disconnect();                               // Baraka's connection drops
    await wait(300);
    const room = rooms.get(info[0].code);
    assert(room.players.has(info[1].playerId), 'seat is kept');
    assert.strictEqual(room.players.get(info[1].playerId).connected, false);
    assert(room.game && room.game.order.length === 3, 'still part of the game');
    const upd = last(socks[0], 'room:update').players.find((p) => p.username === 'Baraka');
    assert(upd.connected === false && upd.msLeft > 0 && upd.msLeft <= 1500, 'others are told he is offline: ' + JSON.stringify(upd));
    const st = last(socks[0], 'game:state');
    assert(st.offline.length === 1 && st.offline[0].username === 'Baraka' && /lost connection/.test(st.activity), JSON.stringify(st.offline));
    ok('a dropped connection keeps the seat and tells everyone who is offline');

    const back = track(await open());                    // the browser reconnects with its saved seat
    const r = await emit(back, 'room:rejoin', { code: info[1].code, playerId: info[1].playerId });
    assert(r.success && r.username === 'Baraka' && r.inGame === true, JSON.stringify(r));
    await wait(250);
    assert.strictEqual(JSON.stringify(last(back, 'game:private-hand')), handBefore, 'same hand as before');
    assert.strictEqual(last(back, 'game:state').players.length, 3);
    assert.strictEqual(room.players.get(info[1].playerId).connected, true);
    assert(last(socks[0], 'room:update').players.every((p) => p.connected), 'everyone online again');
    assert(/back online/.test(last(socks[0], 'game:state').activity));
    ok('reconnecting restores the same hand, the game state, and tells everyone he is back');

    await wait(1800);                                    // the old grace timer must not fire
    assert(room.players.has(info[1].playerId) && room.game.order.length === 3, 'not removed after returning');
    ok('returning cancels the removal timer');

    // the returned connection works for real actions
    const cur = last(back, 'game:state').currentPlayer;
    const who = { Amina: socks[0], Baraka: back, Chebet: socks[2] };
    const res = await emit(who[cur], 'game:draw-card');
    assert(res.success, 'the current player can act');
    ok('the reconnected player can play normally');
    [...socks, back].forEach((s) => s.close());
  }

  // ---------- 2. waiting for a player whose turn it is; then removal after the grace time ----------
  {
    const { socks, info } = await startGame(['Amina', 'Baraka', 'Chebet']);
    const cur = (last(socks[0], 'game:started') || last(socks[0], 'game:state')).currentPlayer;
    const idx = ['Amina', 'Baraka', 'Chebet'].indexOf(cur);
    socks[idx].disconnect();
    await wait(300);
    const others = socks.filter((_, i) => i !== idx);
    const r = await emit(others[0], 'game:draw-card');
    assert(!r.success, 'nobody can take the offline player\'s turn');
    ok('the game waits while the player whose turn it is reconnects');

    await wait(1500);                                    // grace time over
    const room = rooms.get(info[0].code);
    assert(!room.players.has(info[idx].playerId), 'removed after the grace time');
    assert.strictEqual(room.game.order.length, 2);
    assert(room.game.order.every((id) => room.players.has(id)));
    assert(/offline for over/.test(last(others[0], 'game:state').activity), last(others[0], 'game:state').activity);
    assert.notStrictEqual(last(others[0], 'game:state').currentPlayer, cur, 'the turn moved on');
    const late = track(await open());
    const r2 = await emit(late, 'room:rejoin', { code: info[idx].code, playerId: info[idx].playerId });
    assert(!r2.success && /no longer available/.test(r2.message));
    ok('after the grace time the player is removed, the turn moves on, and a late rejoin is refused');
    [...socks, late].forEach((s) => s.close());
  }

  // ---------- 3. refresh / second tab takes the seat over ----------
  {
    const { socks, info } = await startGame(['Amina', 'Baraka']);
    const fresh = track(await open());                   // page refresh: new connection while the old one lingers
    const r = await emit(fresh, 'room:rejoin', { code: info[1].code, playerId: info[1].playerId });
    assert(r.success);
    await wait(200);
    assert((socks[1].log['session:replaced'] || []).length === 1, 'the old tab is told it was replaced');
    socks[1].disconnect(); await wait(300);              // the old tab finally closes
    const room = rooms.get(info[0].code);
    assert.strictEqual(room.players.get(info[1].playerId).connected, true, 'the old connection closing must not mark the player offline');
    ok('a refreshed page takes the seat over and the old connection cannot knock it offline');
    [...socks, fresh].forEach((s) => s.close());
  }

  // ---------- 4. lobby drops are protected too; Leave is immediate ----------
  {
    const a = track(await open());
    const ra = await emit(a, 'room:create', { username: 'Amina', capacity: 3 });
    const b = track(await open());
    const rb = await emit(b, 'room:join', { code: ra.room.code, username: 'Baraka' });
    b.disconnect(); await wait(300);
    assert.strictEqual(last(a, 'room:update').players.find((p) => p.username === 'Baraka').connected, false);
    const b2 = track(await open());
    const rr = await emit(b2, 'room:rejoin', { code: ra.room.code, playerId: rb.playerId });
    assert(rr.success && rr.inGame === false && rr.room.players.length === 2);
    ok('lobby: a dropped player is held and can return');
    await emit(b2, 'room:leave');
    await wait(150);
    assert.strictEqual(last(a, 'room:update').players.length, 1, 'pressing Leave removes at once');
    const rr2 = await emit(track(await open()), 'room:rejoin', { code: ra.room.code, playerId: rb.playerId });
    assert(!rr2.success);
    ok('pressing Leave removes the player immediately (no waiting)');
    [a, b, b2].forEach((s) => s.close());
  }

  // ---------- 5. voice: a drop ends voice for others; the player can rejoin voice ----------
  {
    const { socks, info } = await startGame(['Amina', 'Baraka']);
    const va = await emit(socks[0], 'voice:join'); const vb = await emit(socks[1], 'voice:join');
    assert(vb.success && vb.peers.length === 1 && vb.peers[0].id === va.self, 'peers are known by their public voice id');
    assert(va.self !== info[0].playerId && vb.self !== info[1].playerId, 'the secret seat token is never used as a voice id');
    socks[1].disconnect(); await wait(300);
    assert((socks[0].log['voice:peer-left'] || []).some((p) => p.id === vb.self), 'others drop the dead voice connection');
    const back = track(await open());
    await emit(back, 'room:rejoin', { code: info[1].code, playerId: info[1].playerId });
    const vb2 = await emit(back, 'voice:join');
    assert(vb2.success && vb2.peers.length === 1 && vb2.self === vb.self, 'same public id after reconnecting');
    await wait(150);
    assert((socks[0].log['voice:peer-joined'] || []).some((p) => p.id === vb.self), 'others see him join voice again');
    // signalling reaches the player through the public id, whatever connection they use now
    let got = null; back.on('voice:offer', (d) => { got = d; });
    await emit(socks[0], 'voice:offer', { targetId: vb.self, description: { type: 'offer', sdp: 'x' } });
    await wait(150);
    assert(got && got.senderId === va.self);
    ok('voice: dropped players leave voice, rejoin with the same public id, and signalling follows the new connection');
    [...socks, back].forEach((s) => s.close());
  }

  console.log(`\n${n} reconnect tests passed`);
  server.close(); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
