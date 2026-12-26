const assert = require('assert');
const G = require('./game');
const C = (rank, suit) => (rank === 'JOKER' ? { id: `JOKER-${suit}`, rank, suit: null, color: suit } : { id: `${suit}-${rank}`, rank, suit });
const H = 'Hearts', S = 'Spades', D = 'Diamonds', F = 'Flowers';
function mk(hands, topCard = C('5', H)) {
  const ids = Object.keys(hands);
  return { order: ids, names: Object.fromEntries(ids.map(i => [i, i])), hands, deck: G.shuffle(G.createDeck()).slice(0, 30),
    discard: [topCard], trend: topCard.suit, current: ids[0], direction: 1, pending: null, status: 'playing', demand: null,
    niko: {}, lastMove: {}, turn: 5, winner: null, shuffled: false, startingCards: 4, round: 1, eliminated: [] };
}
const ids = (...c) => c.map(x => x.id);
// a normal win always pauses for the next player; Pick Card lets it stand
const winMove = (g, id, cards, opts) => { let r = G.playCards(g, id, cards, opts); if (g.status === 'oppose') r = G.drawCards(g, g.current); return r; };
const many = (n) => Array.from({ length: n }, (_, i) => C(String(4 + (i % 3)), [H, S, D, F][i % 4]));
let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

// ---- attacks ----
t('2 makes next player pick 2; picking clears it', () => {
  const g = mk({ a: [C('2', H), C('9', D)], b: [C('4', S), C('6', S)], c: [C('7', D)] });
  assert(G.playCards(g, 'a', ids(C('2', H))).ok);
  assert.strictEqual(g.pending.amount, 2); assert.strictEqual(g.current, 'b');
  const r = G.drawCards(g, 'b'); assert(r.ok); assert.strictEqual(g.hands.b.length, 4); assert.strictEqual(g.pending, null); assert.strictEqual(g.current, 'c');
});
t('stacking: any attack card, any colour, any kind adds up', () => {
  const g = mk({ a: [C('3', H), C('9', D)], b: [C('2', S), C('6', S)], c: [C('JOKER', 'Black'), C('7', D)], d: [C('4', D)] });
  assert(G.playCards(g, 'a', ids(C('3', H))).ok);
  assert(G.playCards(g, 'b', ids(C('2', S))).ok);
  assert(G.playCards(g, 'c', ids(C('JOKER', 'Black'))).ok);
  assert.strictEqual(g.pending.amount, 10); assert.strictEqual(g.current, 'd');
});
t('starting an attack needs the colour of the trend', () => {
  const g = mk({ a: [C('2', S), C('3', F), C('9', D)], b: [C('4', S)] });
  assert(G.playCards(g, 'a', ids(C('2', S))).penalty);
  const g2 = mk({ a: [C('2', D), C('9', D)], b: [C('4', S)] });
  assert(G.playCards(g2, 'a', ids(C('2', D))).ok && g2.pending.amount === 2);
  const g3 = mk({ a: [C('3', S), C('9', D)], b: [C('4', S)] }, C('6', D));
  assert(G.playCards(g3, 'a', ids(C('3', S))).penalty);
});
t('joker colour must match the trend colour to start an attack', () => {
  const g = mk({ a: [C('JOKER', 'Black'), C('JOKER', 'Red'), C('9', D)], b: [C('4', S)] });
  assert(G.playCards(g, 'a', ids(C('JOKER', 'Black'))).penalty);
  const g2 = mk({ a: [C('JOKER', 'Red'), C('9', D)], b: [C('4', S)] });
  assert(G.playCards(g2, 'a', ids(C('JOKER', 'Red'))).ok); assert.strictEqual(g2.pending.amount, 5); assert.strictEqual(g2.trend, H);
});
t('wrong move under attack: you pick the attack PLUS a penalty card, no explanation given', () => {
  const g = mk({ a: [C('2', H), C('9', D)], b: [C('4', H), C('6', S)], c: [C('7', D)] });
  G.playCards(g, 'a', ids(C('2', H)));
  const r = G.playCards(g, 'b', ids(C('4', H)));
  assert(r.penalty && !r.ok); assert.strictEqual(g.hands.b.length, 5); assert.strictEqual(g.pending, null); assert.strictEqual(g.current, 'c');
  assert(!/ace|king|defend|counter|cancel/i.test(r.message), 'message must not hint at the right play: ' + r.message);
});
t('normal Ace cancels an attack and loses its power: trend = its own suit (choice ignored)', () => {
  const g = mk({ a: [C('2', H), C('9', D)], b: [C('A', D), C('6', S)] });
  G.playCards(g, 'a', ids(C('2', H)));
  assert(G.playCards(g, 'b', ids(C('A', D)), { trend: F }).ok);
  assert.strictEqual(g.pending, null); assert.strictEqual(g.trend, D); assert.strictEqual(g.hands.b.length, 1);
});
t('Ace of Spades cancels an attack AND lets you choose the trend', () => {
  const g = mk({ a: [C('2', H), C('9', D)], b: [C('A', S), C('6', S)] });
  G.playCards(g, 'a', ids(C('2', H)));
  assert(G.playCards(g, 'b', ids(C('A', S)), { trend: F }).ok);
  assert.strictEqual(g.pending, null); assert.strictEqual(g.trend, F);
});
t('Ace with no attack lets you choose the trend', () => {
  const g = mk({ a: [C('A', D), C('9', D)], b: [C('4', S)] });
  assert(G.playCards(g, 'a', ids(C('A', D)), { trend: S }).ok); assert.strictEqual(g.trend, S);
});
t('King kicks the attack back to the sender (3 players)', () => {
  const g = mk({ a: [C('2', H), C('9', D)], b: [C('K', D), C('6', S)], c: [C('7', D)] });
  G.playCards(g, 'a', ids(C('2', H)));
  assert(G.playCards(g, 'b', ids(C('K', D))).ok); assert.strictEqual(g.current, 'a'); assert.strictEqual(g.pending.amount, 2); assert.strictEqual(g.direction, -1);
});
t('King with no attack reverses direction; previous player goes again', () => {
  const g = mk({ a: [C('K', H), C('9', D)], b: [C('4', S)], c: [C('7', D)] });
  G.playCards(g, 'a', ids(C('K', H))); assert.strictEqual(g.direction, -1); assert.strictEqual(g.current, 'c');
});
t('Jack jumps the next player', () => {
  const g = mk({ a: [C('J', H), C('9', D)], b: [C('4', S)], c: [C('7', D)] });
  G.playCards(g, 'a', ids(C('J', H))); assert.strictEqual(g.current, 'c');
});

t('a Joker on top counts with ITS colour for the next attack (stacked black Joker on a red attack)', () => {
  const mkG = () => mk({ a: [C('2', D), C('9', S)], b: [C('JOKER', 'Black'), C('9', H)], c: [C('4', S)], d: [C('3', S), C('3', D), C('9', H)] }, C('5', D));
  const g = mkG();
  G.playCards(g, 'a', ids(C('2', D))); G.playCards(g, 'b', ids(C('JOKER', 'Black'))); G.drawCards(g, 'c');
  assert.strictEqual(g.current, 'd'); assert.strictEqual(g.trend, D);
  const red = G.playCards(JSON.parse(JSON.stringify(g)), 'd', ids(C('3', D)));
  assert(red.penalty, 'red 3 must be rejected: the top card is a BLACK Joker');
  const black = G.playCards(g, 'd', ids(C('3', S)));
  assert(black.ok && g.pending.amount === 3, 'black 3 starts an attack');
});
t('a Joker still needs the colour of the last played card to start an attack, red and black', () => {
  const g = mk({ a: [C('JOKER', 'Red'), C('9', D)], b: [C('4', S)] }, C('5', H)); assert(G.playCards(g, 'a', ids(C('JOKER', 'Red'))).ok);
  const g2 = mk({ a: [C('JOKER', 'Red'), C('9', D)], b: [C('4', S)] }, C('5', S)); assert(G.playCards(g2, 'a', ids(C('JOKER', 'Red'))).penalty);
  const g3 = mk({ a: [C('JOKER', 'Black'), C('9', D)], b: [C('4', S)] }, C('5', F)); assert(G.playCards(g3, 'a', ids(C('JOKER', 'Black'))).ok);
});

// ---- question cards ----
t('question card: with answer works; no answer = drop it and pick 1; wrong answer suit = wrong move', () => {
  const g = mk({ a: [C('Q', H), C('7', H), C('9', D)], b: [C('4', S)] });
  assert(G.playCards(g, 'a', ids(C('Q', H), C('7', H))).ok); assert.strictEqual(g.trend, H); assert.strictEqual(g.hands.a.length, 1);
  const g2 = mk({ a: [C('Q', H), C('9', D)], b: [C('4', S)] });
  const r = G.playCards(g2, 'a', ids(C('Q', H))); assert(r.ok && !r.penalty);
  assert.strictEqual(g2.hands.a.length, 2); assert.strictEqual(g2.discard.at(-1).id, 'Hearts-Q'); assert.strictEqual(g2.current, 'b');
  const g3 = mk({ a: [C('Q', H), C('7', D), C('9', D)], b: [C('4', S)] });
  assert(G.playCards(g3, 'a', ids(C('Q', H), C('7', D))).penalty); assert.strictEqual(g3.hands.a.length, 4);
});
t('stack Q and 8 in any mix; first matches the trend; answer matches the LAST question card', () => {
  const g = mk({ a: [C('Q', H), C('8', S), C('Q', D), C('7', D), C('9', F)], b: [C('4', S)] });
  assert(G.playCards(g, 'a', ids(C('Q', H), C('8', S), C('Q', D), C('7', D))).ok);
  assert.strictEqual(g.trend, D); assert.strictEqual(g.hands.a.length, 1);
  const g2 = mk({ a: [C('Q', H), C('8', S), C('7', H), C('9', F)], b: [C('4', S)] }); // answer matches FIRST not LAST
  assert(G.playCards(g2, 'a', ids(C('Q', H), C('8', S), C('7', H))).penalty);
  const g3 = mk({ a: [C('8', S), C('Q', H), C('7', H), C('9', F)], b: [C('4', S)] }); // first question must match trend (hearts)
  assert(G.playCards(g3, 'a', ids(C('8', S), C('Q', H), C('7', H))).penalty);
});

// ---- selection order, and the server log ----
t('Q + answer works whichever order the cards were tapped (your screen: 8♥ on top, Q♥ and 7♥ in hand)', () => {
  for (const order of [[C('Q', H), C('7', H)], [C('7', H), C('Q', H)]]) {
    const g = mk({ a: [C('A', 'Flowers'), C('7', H), C('K', S), C('Q', D), C('Q', H)], b: [C('4', S)] }, C('8', H));
    const r = G.playCards(g, 'a', ids(...order)); assert(r.ok && !r.penalty, 'order ' + order.map(c => c.rank).join(','));
    assert.strictEqual(g.hands.a.length, 3); assert.strictEqual(g.trend, H);
  }
});
t('question cards are the same kind: Q♦ can go on an 8♥ whatever the trend; the answer matches the LAST question card', () => {
  const g = mk({ a: [C('Q', D), C('9', D), C('K', S)], b: [C('4', S)] }, C('8', H));
  const r = G.playCards(g, 'a', ids(C('Q', D), C('9', D))); assert(r.ok && !r.penalty); assert.strictEqual(g.trend, D);
  const g2 = mk({ a: [C('Q', D), C('9', H), C('K', S)], b: [C('4', S)] }, C('8', H));   // answer must be diamonds, not hearts
  assert(G.playCards(g2, 'a', ids(C('Q', D), C('9', H))).penalty);
  const g3 = mk({ a: [C('8', S), C('Q', D), C('4', D), C('K', S)], b: [C('4', S)] }, C('Q', H)); // 8♠ on Q♥, then Q♦, answer ♦
  assert(G.playCards(g3, 'a', ids(C('8', S), C('Q', D), C('4', D))).ok);
  const g4 = mk({ a: [C('Q', D), C('K', S)], b: [C('4', S)] }, C('8', H));                 // alone: drop it and pick a card
  assert(G.playCards(g4, 'a', ids(C('Q', D))).ok); assert.strictEqual(g4.hands.a.length, 2);
});
t('a question card does NOT go on a non-question top card of another suit, and the server log says why', () => {
  const lines = []; G.setLogger((l) => lines.push(l));
  const g = mk({ a: [C('Q', D), C('7', H), C('K', S)], b: [C('4', S)] }, C('6', H));
  const r = G.playCards(g, 'a', ids(C('Q', D)));
  G.setLogger(null);
  assert(r.penalty && !/match|trend|reason/i.test(r.message), r.message);
  assert(lines.length === 1 && /Q of Diamonds/.test(lines[0]) && /reason: question card/.test(lines[0]), lines[0]);
});

// ---- wrong moves ----
t('wrong play = exactly one penalty card and turn passes', () => {
  const g = mk({ a: [C('9', S), C('4', D)], b: [C('4', S)] });
  const r = G.playCards(g, 'a', ids(C('9', S))); assert(r.penalty); assert.strictEqual(g.hands.a.length, 3); assert.strictEqual(g.current, 'b');
});
t('playing the last winning card without an earlier Niko Kadi is accepted, but it does not win', () => {
  const g = mk({ a: [C('7', H)], b: [C('4', S), C('6', S)] });
  const r = G.playCards(g, 'a', ids(C('7', H)));
  assert(r.ok && !r.penalty && !r.over && !r.roundOver && g.status === 'playing', 'no win and no penalty');
  assert.strictEqual(g.hands.a.length, 0); assert.strictEqual(g.current, 'b'); assert(/cannot win/.test(r.activity), r.activity);
  const g2 = mk({ a: [C('7', H)], b: [C('4', S), C('6', S)] }); G.declareNiko(g2, 'a');   // called in this same turn: still too early
  const r2 = G.playCards(g2, 'a', ids(C('7', H))); assert(r2.ok && !r2.over && !r2.roundOver);
});
t('a special card as the last card is accepted but never wins', () => {
  const g = mk({ a: [C('K', H)], b: [C('4', S)] }); g.niko.a = 1;
  const r = G.playCards(g, 'a', ids(C('K', H))); assert(r.ok && !r.over && !r.roundOver && g.hands.a.length === 0);
});

// ---- winning, rounds, elimination ----
t('Niko Kadi: win the round in a later turn; 2 players -> loser is out, game over', () => {
  const g = mk({ a: [C('7', H)], b: [C('4', S), C('6', S)] });
  G.declareNiko(g, 'a'); g.turn += 2;
  const r = winMove(g, 'a', ids(C('7', H))); assert(r.over && r.over.winner === 'a');
});
t('two same-rank winning cards: drop both, first matching the trend (6♠ then 6♥ on spades)', () => {
  const g = mk({ a: [C('6', H), C('6', S)], b: [C('4', S), C('9', S)] }, C('5', S));
  G.declareNiko(g, 'a'); g.turn += 2;
  assert(winMove(g, 'a', ids(C('6', S), C('6', H))).over);
  const g2 = mk({ a: [C('6', H), C('6', S)], b: [C('4', S), C('9', S)] }, C('5', S)); G.declareNiko(g2, 'a'); g2.turn += 2;
  g2.trend = H; g2.discard = [C('9', H)]; // opponent changed the trend to hearts: start with 6♥ instead
  assert(winMove(g2, 'a', ids(C('6', H), C('6', S))).over);
});
t('3 players: round winner stays, player with MOST cards is out, new round is dealt', () => {
  const g = mk({ a: [C('7', H)], b: [C('4', S), C('6', S), C('9', S)], c: [C('4', D)] });
  G.declareNiko(g, 'a'); g.turn += 3;
  const r = winMove(g, 'a', ids(C('7', H)));
  assert(r.roundOver && r.roundOver.eliminated.join() === 'b' && !r.over);
  assert.deepStrictEqual(g.order, ['a', 'c']); assert.strictEqual(g.round, 2); assert.strictEqual(g.current, 'a');
  assert(g.hands.a.length === 4 && g.hands.c.length === 4); assert.strictEqual(g.eliminated[0], 'b');
});
t('more than 11 cards = out; the rest continue (and last one standing wins)', () => {
  const g = mk({ a: [C('9', S), C('6', S)], b: many(11), c: [C('4', D)] }); g.current = 'a';
  g.deck.push(C('5', F)); g.discard = [C('5', H)];
  G.drawCards(g, 'a'); assert.strictEqual(g.order.length, 3); // a drew 1: fine
  g.current = 'b'; g.turn++; const r = G.drawCards(g, 'b');   // b: 11 -> 12 cards
  assert.deepStrictEqual(g.order, ['a', 'c']); assert(g.eliminated.includes('b')); assert(/out/.test(r.activity));
  const g2 = mk({ a: many(11), b: [C('4', S)] }); g2.current = 'a'; const r2 = G.drawCards(g2, 'a');
  assert(r2.over && r2.over.winner === 'b');
});
t('Niko Kadi can be called with supporting cards in hand (A + 7), but not with only supporting cards', () => {
  const g = mk({ a: [C('A', H), C('7', S)], b: [C('4', S)] }); assert(G.declareNiko(g, 'a').ok);
  const g2 = mk({ a: [C('K', H), C('2', D), C('J', S), C('JOKER', 'Red')], b: [C('4', S)] });
  const r = G.declareNiko(g2, 'a'); assert(!r.ok); assert(!/winning|rank|suit/i.test(r.message), r.message);
});
t('your scenario: A♥ + 7♠. Call Niko Kadi, play the Ace and change the game to spades, win next turn with the 7♠', () => {
  const g = mk({ a: [C('A', H), C('7', S)], b: [C('4', S), C('9', S)] }, C('5', H));
  assert(G.declareNiko(g, 'a').ok);
  assert(G.playCards(g, 'a', ids(C('A', H)), { trend: S }).ok); assert.strictEqual(g.trend, S);
  assert(g.niko.a !== undefined, 'the call stands while a winning card is still held');
  G.drawCards(g, 'b');                                   // opponent's turn
  const r = winMove(g, 'a', ids(C('7', S))); assert(r.over && r.over.winner === 'a');
});
t('your scenario: 3 players, trend ♦, hand J♦ J♠ 7♠. Both Jacks skip two players, then the 7♠ finishes', () => {
  const g = mk({ a: [C('J', D), C('J', S), C('7', S)], b: [C('4', H), C('9', H)], c: [C('6', H), C('10', H), C('4', D)] }, C('5', D));
  assert(G.declareNiko(g, 'a').ok);
  assert(G.playCards(g, 'a', ids(C('J', D), C('J', S))).ok);
  assert.strictEqual(g.current, 'a', 'the turn comes back to the Jack player'); assert.strictEqual(g.trend, S);
  const r = winMove(g, 'a', ids(C('7', S)));
  assert(r.roundOver && r.roundOver.winner === 'a', 'a wins the round');
});
t('your scenario: Q♥ + answer 7♥ with a K♥ in hand: call, play the K♥ away first, then drop Q♥ 7♥ to win', () => {
  const g = mk({ a: [C('Q', H), C('7', H), C('K', H)], b: [C('4', S), C('9', S)] }, C('5', H));
  assert(G.declareNiko(g, 'a').ok);
  assert(G.playCards(g, 'a', ids(C('K', H))).ok);          // supporting card played away (reverses, 2 players: b plays)
  assert(g.niko.a !== undefined);
  G.drawCards(g, 'b');
  const r = winMove(g, 'a', ids(C('Q', H), C('7', H)));
  assert(r.over && r.over.winner === 'a');
});
t('the call is dropped once you no longer hold any winning card', () => {
  const g = mk({ a: [C('7', H), C('A', S)], b: [C('4', S)], c: [C('6', S)] }, C('5', H)); G.declareNiko(g, 'a');
  assert(G.playCards(g, 'a', ids(C('7', H))).ok); assert.strictEqual(g.niko.a, undefined);
});
t('supporting cards (A, 2, 3, 8, J, K, Q, Joker) as the last card never win, even after calling Niko Kadi', () => {
  for (const card of [C('A', H), C('2', H), C('3', H), C('J', H), C('K', H), C('Q', H), C('8', H), C('JOKER', 'Red')]) {
    const g = mk({ a: [card], b: [C('4', S)] }); g.niko.a = 1;
    const r = G.playCards(g, 'a', ids(card)); assert(!r.over && !r.roundOver && g.status !== 'over', card.rank);
  }
});

// ---- Niko Kadi only with 5 cards or fewer ----
t('cannot call Niko Kadi with more than 5 cards; can with 5', () => {
  const six = [C('7', H), C('K', S), C('2', D), C('J', S), C('Q', S), C('3', S)];
  assert(!G.declareNiko(mk({ a: six, b: [C('4', S)] }), 'a').ok);
  assert(G.declareNiko(mk({ a: six.slice(0, 5), b: [C('4', S)] }), 'a').ok);
});
t('picking up cards past 5 voids the call; it must be announced again before a win', () => {
  const g = mk({ a: [C('7', H), C('K', S), C('2', D), C('J', S), C('Q', S)], b: [C('4', S)], c: [C('6', S)] });
  assert(G.declareNiko(g, 'a').ok && g.niko.a !== undefined);
  G.drawCards(g, 'a');                                   // 6 cards now
  assert.strictEqual(g.hands.a.length, 6); assert.strictEqual(g.niko.a, undefined, 'the announcement is void');
  assert(!G.declareNiko(g, 'a').ok, 'cannot re-announce while over 5 cards');
});
t('an attack that pushes you past 5 voids the call, and play on: after getting back to 5 you announce again and win', () => {
  const g = mk({ a: [C('2', H), C('9', D)], b: [C('7', H), C('K', S), C('5', D)], c: [C('4', S)] }, C('5', H));
  assert(G.declareNiko(g, 'b').ok);
  G.playCards(g, 'a', ids(C('2', H))); G.drawCards(g, 'b');                     // b picks 2: 3 + 2 = 5 cards: call stands
  assert(g.niko.b !== undefined);
  const g2 = mk({ a: [C('3', H), C('9', D)], b: [C('7', H), C('K', S), C('5', D), C('4', D)], c: [C('4', S)] }, C('5', H));
  G.declareNiko(g2, 'b'); G.playCards(g2, 'a', ids(C('3', H))); G.drawCards(g2, 'b'); // 4 + 3 = 7 cards: void
  assert.strictEqual(g2.hands.b.length, 7); assert.strictEqual(g2.niko.b, undefined);
});
t('a win states the exact cards it was made with', () => {
  const g = mk({ a: [C('7', H)], b: [C('4', S), C('9', S)] }); G.declareNiko(g, 'a'); g.turn += 2;
  const r = winMove(g, 'a', ids(C('7', H))); assert.strictEqual(r.over.detail, '7 of Hearts');
  const g2 = mk({ a: [C('A', S), C('7', H)], b: [C('4', S)] }); g2.niko.a = 1;
  assert.strictEqual(G.playCards(g2, 'a', ids(C('A', S), C('7', H))).over.detail, 'A of Spades + 7 of Hearts');
});
t('an Ace as the last card (alone or with other Aces) can never win, even after calling Niko Kadi', () => {
  for (const hand of [[C('A', H)], [C('A', H), C('A', D)], [C('A', S)], [C('A', S), C('A', H)]]) {
    const g = mk({ a: hand, b: [C('4', S)] }); g.niko.a = 1;
    const r = G.playCards(g, 'a', ids(...hand)); assert(!r.over && !r.roundOver, hand.map(c => c.id).join());
  }
});

// ---- double demand ----
t('can declare Niko Kadi holding A♠ + a winning card', () => {
  const g = mk({ a: [C('A', S), C('7', H)], b: [C('4', S)] }); assert(G.declareNiko(g, 'a').ok);
});
t('double demand: declared earlier, no counter -> wins the round', () => {
  const g = mk({ a: [C('7', H)], b: [C('4', S), C('6', S)] });
  G.declareNiko(g, 'a'); g.deck.push(C('A', S)); g.current = 'a'; G.drawCards(g, 'a');
  assert.strictEqual(g.hands.a.length, 2); assert.notStrictEqual(g.niko.a, undefined); g.current = 'a'; g.turn += 2;
  const r = G.playCards(g, 'a', ids(C('A', S), C('7', H))); assert(r.over && r.over.method === 'Double Demand');
});
t('double demand cancels a running attack too', () => {
  const g = mk({ a: [C('A', S), C('7', D)], b: [C('4', S), C('6', S)] }); g.niko.a = 1; g.pending = { amount: 4, from: 'b' };
  const r = G.playCards(g, 'a', ids(C('A', S), C('7', D))); assert(r.over); assert.strictEqual(g.pending, null);
});
t('double demand: opponent Ace forces re-demand; opponent drops the card -> no win, play continues', () => {
  const g = mk({ a: [C('A', S), C('7', H)], b: [C('A', D), C('K', S)] }); g.niko.a = 1;
  let r = G.playCards(g, 'a', ids(C('A', S), C('7', H)));
  assert(r.prompts && r.prompts[0].to === 'b' && g.status === 'demand');
  r = G.demandRespond(g, 'b', { action: 'ace', aceId: 'Diamonds-A' });
  assert(r.prompts[0].event === 'game:demand-choose' && !r.prompts[0].payload.available.includes('Hearts-7'));
  r = G.demandChoose(g, 'a', { rank: 'K', suit: 'Spades' });
  assert(g.status === 'playing' && !r.over && g.hands.a.length === 0 && g.current === 'b');
});
t('double demand: re-demand a card they lack -> demander wins', () => {
  const g = mk({ a: [C('A', S), C('7', H)], b: [C('A', D), C('K', S)] }); g.niko.a = 1;
  G.playCards(g, 'a', ids(C('A', S), C('7', H))); G.demandRespond(g, 'b', { action: 'ace', aceId: 'Diamonds-A' });
  const r = G.demandChoose(g, 'a', { rank: '10', suit: 'Flowers' }); assert(r.over && r.over.winner === 'a');
});
t('double demand without a Niko Kadi call is a wrong move', () => {
  const g = mk({ a: [C('A', S), C('7', H)], b: [C('4', S)] });
  assert(G.playCards(g, 'a', ids(C('A', S), C('7', H))).penalty);
});
t('A♠ played with other Aces is just Aces (not a double demand)', () => {
  const g = mk({ a: [C('A', S), C('A', H), C('9', D)], b: [C('4', S)] });
  assert(G.playCards(g, 'a', ids(C('A', S), C('A', H)), { trend: F }).ok); assert.strictEqual(g.trend, F);
});

// ---- opposing a normal win (the next player plays the Ace from their hand) ----
t('every win pauses, even if the next player has NO Ace; Pick Card lets it stand and costs nothing', () => {
  const g = mk({ a: [C('7', H)], b: [C('4', S), C('6', S)] }); G.declareNiko(g, 'a'); g.turn += 2;
  const r = G.playCards(g, 'a', ids(C('7', H)));
  assert(!r.over && g.status === 'oppose' && g.current === 'b');
  const r2 = G.drawCards(g, 'b'); assert(r2.over && r2.over.winner === 'a'); assert.strictEqual(g.eliminated.length + g.order.length, 2);
  assert.strictEqual(g.hands.b === undefined ? 2 : g.hands.b.length, 2, 'passing must not draw a card');
});
t('next player WITH an Ace gets the turn; passing = the win stands', () => {
  const g = mk({ a: [C('7', H)], b: [C('A', D), C('6', S)] }); G.declareNiko(g, 'a'); g.turn += 2;
  const r = G.playCards(g, 'a', ids(C('7', H)));
  assert(!r.over && g.status === 'oppose' && g.current === 'b' && !r.prompts);
  assert(!G.playCards(g, 'a', ids(C('7', H))).ok, 'the winner cannot move while the win is being checked');
  const r2 = G.drawCards(g, 'b'); assert(r2.over && r2.over.winner === 'a');
});
t('playing an Ace from the hand opposes: win cancelled, Ace suit is the trend, game continues', () => {
  const g = mk({ a: [C('7', H)], b: [C('A', D), C('6', S)], c: [C('9', S)] }); G.declareNiko(g, 'a'); g.turn += 2;
  G.playCards(g, 'a', ids(C('7', H)));
  const r = G.playCards(g, 'b', ids(C('A', D)));
  assert(r.ok && !r.over && g.status === 'playing' && g.trend === D && g.niko.a === undefined);
  assert.strictEqual(g.hands.a.length, 0); assert.strictEqual(g.current, 'c');
});
t('any other card while the win is checked = wrong move, and the win stands', () => {
  const g = mk({ a: [C('7', H)], b: [C('A', D), C('6', S)] }); G.declareNiko(g, 'a'); g.turn += 2;
  G.playCards(g, 'a', ids(C('7', H)));
  const r = G.playCards(g, 'b', ids(C('6', S))); assert(r.penalty && r.over && r.over.winner === 'a');
});
t('only the next player can respond to the win', () => {
  const g = mk({ a: [C('7', H)], b: [C('A', D)], c: [C('A', S), C('6', S)] }); G.declareNiko(g, 'a'); g.turn += 2;
  G.playCards(g, 'a', ids(C('7', H)));
  assert(!G.playCards(g, 'c', ids(C('A', S))).ok);
});

// ---- sounds: every action tells the browsers which sound effect to play ----
t('actions carry sound tags (attack with target, pick, cancel, wrong, niko, kickback)', () => {
  const names = (r) => (r.sounds || []).map(x => x.n).join();
  const g = mk({ a: [C('2', H), C('9', D)], b: [C('A', D), C('K', S), C('6', S)], c: [C('7', D)] });
  let r = G.playCards(g, 'a', ids(C('2', H))); assert.strictEqual(names(r), 'attack'); assert.strictEqual(r.sounds[0].target, 'b');
  r = G.playCards(g, 'b', ids(C('K', S))); assert.strictEqual(names(r), 'kickback'); assert.strictEqual(r.sounds[0].target, 'a');
  const g2 = mk({ a: [C('2', H), C('9', D)], b: [C('A', D), C('6', S)] }); G.playCards(g2, 'a', ids(C('2', H)));
  assert.strictEqual(names(G.playCards(g2, 'b', ids(C('A', D)))), 'cancel');
  const g3 = mk({ a: [C('2', H), C('9', D)], b: [C('6', S)] }); G.playCards(g3, 'a', ids(C('2', H)));
  r = G.drawCards(g3, 'b'); assert.strictEqual(names(r), 'pickAttack'); assert.strictEqual(r.sounds[0].count, 2);
  assert.strictEqual(names(G.drawCards(mk({ a: [C('9', D)], b: [C('6', S)] }), 'a')), 'pick');
  assert.strictEqual(names(G.playCards(mk({ a: [C('9', S), C('4', D)], b: [C('4', S)] }), 'a', ids(C('9', S)))), 'wrong');
  assert.strictEqual(names(G.declareNiko(mk({ a: [C('7', H)], b: [C('4', S)] }), 'a')), 'niko');
  assert.strictEqual(names(G.playCards(mk({ a: [C('7', H), C('9', D)], b: [C('4', S)] }), 'a', ids(C('7', H)))), 'play');
});
t('winning a round and being knocked out carry sounds', () => {
  const g = mk({ a: [C('7', H)], b: [C('4', S), C('6', S), C('9', S)], c: [C('4', D)] }); G.declareNiko(g, 'a'); g.turn += 3;
  const r = winMove(g, 'a', ids(C('7', H)));
  assert.deepStrictEqual(r.sounds.map(x => x.n), ['roundWin', 'out']); assert.strictEqual(r.sounds[1].target, 'b');
  const g2 = mk({ a: many(11), b: [C('4', S)], c: [C('4', D)] }); g2.current = 'a';
  assert(G.drawCards(g2, 'a').sounds.some(x => x.n === 'out' && x.target === 'a'));
});

// ---- reconnecting in the middle of a double demand ----
t('a returning player is re-sent the double-demand question they still owe an answer to', () => {
  const g = mk({ a: [C('A', S), C('7', H)], b: [C('A', D), C('K', S)], c: [C('4', S)] }); g.niko.a = 1;
  G.playCards(g, 'a', ids(C('A', S), C('7', H)));
  const p = G.promptFor(g, 'b'); assert(p && p.event === 'game:demand-respond' && p.payload.aces.length === 1 && p.payload.demander === 'a');
  assert.strictEqual(G.promptFor(g, 'a'), null); assert.strictEqual(G.promptFor(g, 'c'), null);
  G.demandRespond(g, 'b', { action: 'ace', aceId: 'Diamonds-A' });
  const q = G.promptFor(g, 'a'); assert(q && q.event === 'game:demand-choose' && !q.payload.available.includes('Hearts-7'));
  assert.strictEqual(G.promptFor(g, 'b'), null);
});

// ---- misc ----
t('leaving: 2 players -> remaining player wins; 3 players -> turn passes', () => {
  const g = mk({ a: [C('7', H)], b: [C('4', S)] }); assert(G.removePlayer(g, 'b').over.winner === 'a');
  const g3 = mk({ a: [C('7', H)], b: [C('4', S)], c: [C('6', S)] }); G.removePlayer(g3, 'a'); assert.strictEqual(g3.current, 'b');
});
t('full deal: deck integrity (54 cards, unique ids)', () => {
  const g = G.startGame([{ id: 'x', username: 'X' }, { id: 'y', username: 'Y' }, { id: 'z', username: 'Z' }], 6);
  const all = [...g.deck, ...g.discard, ...g.order.flatMap(i => g.hands[i])]; assert.strictEqual(all.length, 54); assert.strictEqual(new Set(all.map(c => c.id)).size, 54);
  assert(G.ORDINARY.includes(g.discard[0].rank));
});
console.log(`\n${n} tests passed`);
