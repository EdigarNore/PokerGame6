const G = require('./game');
let games = 0, wins = 0, stuck = 0, demandWins = 0, penalties = 0, rounds = 0, outs = 0, over11 = 0;
function total(g) { return g.deck.length + g.discard.length + g.order.reduce((n, i) => n + g.hands[i].length, 0); }
function note(g, r) { if (r && r.roundOver) { rounds++; outs += r.roundOver.eliminated.length; } if (r && /more than 11/.test(r.activity || '')) over11++; }
const rnd = (a) => a[Math.floor(Math.random() * a.length)];
for (let k = 0; k < 3000; k++) {
  const n = 2 + (k % 5);
  const g = G.startGame(Array.from({ length: n }, (_, i) => ({ id: 'p' + i, username: 'P' + i })), 3 + (k % 4));
  let steps = 0, over = false;
  while (!over && steps++ < 4000) {
    if (g.status === 'demand') {
      const d = g.demand; let r;
      if (d.phase === 'respond') r = G.demandRespond(g, d.responder, Math.random() < 0.5 ? { action: 'pass' } : { action: 'ace', aceId: g.hands[d.responder].find(c => c.rank === 'A').id });
      else r = G.demandChoose(g, d.demander, rnd(G.RANKS.flatMap(rk => G.SUITS.map(s => ({ rank: rk, suit: s })))));
      note(g, r); if (r.over) { over = true; demandWins++; }
    } else {
      const id = g.current, hand = g.hands[id];
      let r;
      if (Math.random() < 0.3) G.declareNiko(g, id);
      const tries = [];
      for (const c of hand) tries.push([c.id]);
      for (let i = 0; i < 6; i++) { const a = rnd(hand), b = rnd(hand); if (a && b && a !== b) tries.push([a.id, b.id]); }
      const a = hand.find(c => c.id === 'Spades-A'); if (a && hand.length > 1) tries.push([a.id, ...hand.filter(c => c !== a).map(c => c.id)]);
      tries.push(hand.map(c => c.id));
      let played = false;
      for (const t of G.shuffle(tries)) {
        const before = total(g);
        r = G.playCards(g, id, t, { trend: rnd(G.SUITS) });
        if (total(g) !== before) throw new Error('card count changed on play');
        if (r.penalty) { penalties++; played = true; break; }
        if (r.ok) { played = true; break; }
      }
      if (!played) r = G.drawCards(g, id);
      note(g, r); if (r && r.over) { over = true; if (r.over.method !== 'Double Demand') wins++; }
    }
    if (total(g) !== 54) throw new Error(`card total ${total(g)} at game ${k}`);
    if (g.order.some(i => g.hands[i].length > 11)) throw new Error('someone kept more than 11 cards');
    if (g.status === 'playing' && !g.order.includes(g.current)) throw new Error('current player not seated');
  }
  games++; if (!over) stuck++;
}
console.log({ games, normalWins: wins, demandWins, roundsPlayed: rounds, playersOutByRound: outs, playersOutByOver11: over11, unfinished: stuck });
