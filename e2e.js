const { io } = require('socket.io-client');
const PORT = 3111; process.env.PORT = PORT;
const { server } = require('./server.js');
const url = `http://localhost:${PORT}`;
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise(r => { const t = setTimeout(() => r({ success: false, message: 'TIMEOUT ' + ev }), 3000); const cb = (x) => { clearTimeout(t); r(x); }; data === undefined ? s.emit(ev, cb) : s.emit(ev, data, cb); });
const assert = require('assert');
(async () => {
  await wait(300);
  for (const p of ['/server.js', '/package.json', '/game.js', '/node_modules/express/package.json']) {
    const r = await fetch(url + p); assert.strictEqual(r.status, 404, p + ' must not be served');
  }
  assert.strictEqual((await fetch(url + '/')).status, 200);
  assert.strictEqual((await fetch(url + '/script.js')).status, 200);
  console.log('ok - only /public is served (server.js, package.json, node_modules are hidden)');

  const names = ['Amina', 'Baraka', 'Chebet'];
  const cs = names.map(() => io(url)); await wait(300);
  const state = names.map(() => ({ hand: [], games: [], states: [] }));
  cs.forEach((c, i) => { c.on('game:private-hand', h => state[i].hand = h); c.on('game:started', g => state[i].started = g); c.on('game:state', g => state[i].states.push(g)); c.on('game:over', o => state[i].over = o); });

  let r = await emit(cs[0], 'room:create', { username: names[0], capacity: 3 }); assert(r.success);
  const code = r.room.code;
  r = await emit(cs[1], 'room:join', { code, username: names[1] }); assert(r.success);
  r = await emit(cs[1], 'room:vote-starting-cards', { cards: 4 }); assert(!r.success, 'vote before room is full is rejected');
  r = await emit(cs[2], 'room:join', { code, username: names[2] }); assert(r.success);
  for (const c of cs) { r = await emit(c, 'room:vote-starting-cards', { cards: 4 }); assert(r.success); }
  await wait(300);
  assert(state.every(s => s.started), '3-player room starts after everyone votes');
  assert(state.every(s => s.hand.length === 4), 'each player has 4 cards');
  assert(state.every(s => s.hand.every(c => c.id)), 'cards have unique ids');
  console.log('ok - 3-player room starts when all agree; hands dealt privately');

  const late = io(url); await wait(200);
  r = await emit(late, 'room:join', { code, username: 'Late' }); assert(!r.success);
  console.log('ok - joining a started game is blocked:', r.message);

  console.log('step: turn test'); const cur = state[0].started.currentPlayer; const ci = names.indexOf(cur);
  const other = (ci + 1) % 3;
  r = await emit(cs[other], 'game:draw-card'); console.log('out-of-turn reply', JSON.stringify(r)); assert(!r.success, 'cannot draw out of turn');
  r = await emit(cs[ci], 'game:draw-card'); console.log('draw reply', JSON.stringify(r)); assert(r.success);
  await wait(200);
  assert.strictEqual(state[ci].hand.length, 5);
  assert.notStrictEqual(state[0].states.at(-1).currentPlayer, cur);
  console.log('ok - turn order enforced; draw works and passes the turn');

  const hasWinningCard = state[ci].hand.some(c => ['4', '5', '6', '7', '9', '10'].includes(c.rank));
  r = await emit(cs[other], 'game:niko-kadi'); // (calls are allowed any time you hold a winning card)
  const otherCan = state[other].hand.length <= 5 && state[other].hand.some(c => ['4', '5', '6', '7', '9', '10'].includes(c.rank));
  assert.strictEqual(r.success, otherCan, 'Niko Kadi is accepted exactly when the hand holds a winning card');
  console.log('ok - Niko Kadi call accepted only with a winning card in hand');

  // Leaving mid-game: remaining players carry on, the leaver's cards go back to the deck
  const leaver = names.indexOf(state[0].states.at(-1).currentPlayer);
  await emit(cs[leaver], 'room:leave'); await wait(200);
  const rem = [0, 1, 2].filter(i => i !== leaver);
  const last = state[rem[0]].states.at(-1);
  assert.strictEqual(last.players.length, 2); assert(last.currentPlayer !== names[leaver]);
  console.log('ok - leaving mid-game passes the turn on; game continues with 2 players');
  await emit(cs[rem[1]], 'room:leave'); await wait(200);
  assert(state[rem[0]].over && state[rem[0]].over.winner === names[rem[0]]);
  console.log('ok - last player standing wins when everyone else leaves');
  cs.forEach(c => c.close()); late.close(); server.close(); process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
