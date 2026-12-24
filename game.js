'use strict';
/**
 * Niko Kadi rules engine (no networking). All state lives in a plain `game` object.
 * Every action returns: { ok, message?, activity?, penalty?, shuffled?, over?, roundOver?, prompts? }
 */
const crypto = require('crypto');

const SUITS = ['Hearts', 'Spades', 'Diamonds', 'Flowers'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const ORDINARY = ['4', '5', '6', '7', '9', '10']; // answer / winning cards
const QUESTION = ['Q', '8'];
const ATTACK_VALUE = { '2': 2, '3': 3, JOKER: 5 }; // cards that start or stack an attack
const WRONG_PLAY_PENALTY = 1;       // cards picked for a wrong move (plus the attack, if one is running)
const DOUBLE_DEMAND_PENALTY = 0;    // cards the demander picks when the demanded card is dropped
const OPPOSED_WIN_PENALTY = 0;      // cards the player picks when the next player opposes their win with an Ace
const MAX_HAND = 11;                // more than this many cards and you are out
const MAX_NIKO_HAND = 5;            // Niko Kadi can only be called (and kept) with this many cards or fewer

let logger = () => {};
function setLogger(fn) { logger = typeof fn === 'function' ? fn : () => {}; }
const cardKey = (c) => `${c.rank}|${c.suit}`;
const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (message, extra = {}) => ({ ok: false, message, ...extra });
// Every result can carry `sounds` so each player's browser can play the right sound effect for what just happened.
const withSounds = (res, ...list) => { res.sounds = [...(res.sounds || []), ...list]; return res; };

function createDeck() {
  const deck = [];
  for (const suit of SUITS) for (const rank of RANKS) deck.push({ id: `${suit}-${rank}`, suit, rank });
  deck.push({ id: 'JOKER-Red', suit: null, rank: 'JOKER', color: 'Red' }, { id: 'JOKER-Black', suit: null, rank: 'JOKER', color: 'Black' });
  return deck;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Fresh shuffle and deal for the given players (used for round 1 and every later round).
function dealRound(g, ids) {
  const deck = shuffle(createDeck());
  g.hands = {};
  for (const id of ids) g.hands[id] = [];
  for (let i = 0; i < g.startingCards; i++) for (const id of ids) g.hands[id].push(deck.pop());
  const [first] = deck.splice(deck.findIndex((c) => ORDINARY.includes(c.rank)), 1);
  Object.assign(g, {
      deck, discard: [first], trend: first.suit, direction: 1,
      pending: null, status: 'playing', demand: null, oppose: null, niko: {}, lastMove: {},
      previousTopCard: null, recentPlay: [],
  });
}

function startGame(players, startingCards = 4) {
  const order = players.map((p) => p.id);
  const names = {};
  for (const p of players) names[p.id] = p.username;
  const g = {
    order, names, hands: {}, deck: [], discard: [], trend: null,
    current: order[crypto.randomInt(order.length)], direction: 1,
    pending: null, status: 'playing', demand: null, niko: {},
    turn: 1, winner: null, shuffled: false, startingCards, round: 1, eliminated: [],
  };
  dealRound(g, order);
  return g;
}

// ---------- helpers ----------
const top = (g) => g.discard[g.discard.length - 1];
const nm = (g, id) => g.names[id] || 'A player';
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function seatFrom(g, fromId, steps) {
  const n = g.order.length;
  const i = g.order.indexOf(fromId);
  return g.order[(((i + g.direction * steps) % n) + n) % n];
}
function setCurrent(g, id) { g.current = id; g.turn++; }

function recycle(g) {
  if (g.discard.length <= 1) return false;
  const keep = g.discard.pop();
  g.deck = shuffle(g.discard);
  g.discard = [keep];
  g.shuffled = true;
  return true;
}
function drawInto(g, id, count) {
  let drawn = 0;
  while (drawn < count) {
    if (g.deck.length === 0 && !recycle(g)) break;
    g.hands[id].push(g.deck.pop());
    drawn++;
  }
  if (g.deck.length === 0) recycle(g);
  // Picking up cards past the Niko Kadi limit makes the announcement void: it has to be made again.
  if (g.hands[id].length > MAX_NIKO_HAND) delete g.niko[id];
  return drawn;
}
function takeShuffled(g) { const s = g.shuffled; g.shuffled = false; return s; }

const isRedSuit = (s) => s === 'Hearts' || s === 'Diamonds';
const cardColor = (c) => (c.rank === 'JOKER' ? c.color : isRedSuit(c.suit) ? 'Red' : 'Black');
// Colour that an attack card must match: the colour of the last played card. A Joker has no suit, so when a Joker
// is on top its own colour counts; otherwise it is the colour of the current trend.
const trendColor = (g) => {
  const t = top(g);
  if (t && t.rank === 'JOKER') return t.color;
  return isRedSuit(g.trend) ? 'Red' : 'Black';
};
// An attack can only be STARTED with an attack card matching the colour of the trend.
const attackEntryOk = (g, card) => cardColor(card) === trendColor(g);

function entryOk(g, card) {
  return card.suit === g.trend || card.rank === top(g).rank;
}
// Q and 8 are the same kind of card: a question card can be played on the trend, on the same rank,
// or on ANY question card (like putting a 6 on a 6), e.g. a Q of diamonds on an 8 of hearts.
function questionEntryOk(g, card) {
  return entryOk(g, card) || QUESTION.includes(top(g).rank);
}

// Winning sequence in the exact order given (ignores entry): ordinary group, or question run + answers.
function isWinningSequence(seq) {
  if (!seq.length) return false;
  if (seq.every((c) => c.rank === seq[0].rank && ORDINARY.includes(c.rank))) return true;
  let i = 0;
  while (i < seq.length && QUESTION.includes(seq[i].rank)) i++;
  if (i === 0 || i === seq.length) return false;
  const answers = seq.slice(i);
  return answers.every((c) => ORDINARY.includes(c.rank) && c.rank === answers[0].rank) &&
    answers[0].suit === seq[i - 1].suit;
}
// You may call Niko Kadi with 5 cards or fewer, while holding at least one winning card (4, 5, 6, 7, 9 or 10). Other cards (A, 2, 3, 8, J, K, Q,
// Joker) are only "supporting" cards: they can help you get there, but you can never finish the game on them.
function canClaim(hand) {
  return hand.length <= MAX_NIKO_HAND && hand.some((c) => ORDINARY.includes(c.rank));
}

// The call only stays valid while you still hold a winning card.
function refreshNiko(g, id) {
  if (g.niko[id] !== undefined && !canClaim(g.hands[id])) delete g.niko[id];
}

// Question cards go first and their answer last, whatever order the cards were tapped in.
function questionsFirst(cards) {
  const isQ = (c) => QUESTION.includes(c.rank);
  if (!cards.some(isQ) || cards.every(isQ)) return cards;
  return [...cards.filter(isQ), ...cards.filter((c) => !isQ(c))];
}

// Classify a normal (no pending attack) move. Errors carry a reason for the SERVER LOG only; players are never told.
function classify(g, cards) {
  const n = cards.length;
  const r = cards[0].rank;
  const sameRank = cards.every((c) => c.rank === r);
  const noEntry = 'the first card matches neither the trend nor the top card';

  // Attack cards (2, 3 or Joker): start an attack only on a matching colour.
  if (sameRank && ATTACK_VALUE[r] !== undefined) {
    if (!attackEntryOk(g, cards[0])) return { error: `an attack card must be ${trendColor(g)} like the last played card` };
    return { type: 'attack', amount: ATTACK_VALUE[r] * n, changesTrend: r !== 'JOKER' };
  }
  if (cards.every((c) => c.rank === 'A')) return { type: 'ace' };

  // Question cards (Q / 8, same or mixed), optionally followed by an answer to the LAST question card.
  let i = 0;
  while (i < n && QUESTION.includes(cards[i].rank)) i++;
  if (i === n) {
    if (!questionEntryOk(g, cards[0])) return { error: `question card: ${noEntry}` };
    return { type: 'questionDrop' }; // dropped with no answer: the player picks a card
  }
  if (i > 0) {
    if (!questionEntryOk(g, cards[0])) return { error: `question card: ${noEntry}` };
    if (!isWinningSequence(cards)) return { error: 'the answer must be a 4, 5, 6, 7, 9 or 10 of the same suit as the LAST question card' };
    return { type: 'question', winning: true };
  }

  if (sameRank) {
    if (!entryOk(g, cards[0])) return { error: noEntry };
    if (ORDINARY.includes(r)) return { type: 'ordinary', winning: true };
    if (r === 'J') return { type: 'jump', n };
    if (r === 'K') return { type: 'kick', n };
  }
  return { error: 'these cards cannot be played together' };
}

function removeFromHand(g, id, cards) {
  g.previousTopCard = top(g);
  g.recentPlay = cards.slice();

  const ids = new Set(cards.map((c) => c.id));
  g.hands[id] = g.hands[id].filter((c) => !ids.has(c.id));
  g.discard.push(...cards);
}

// A wrong move is punished, and nothing is explained. Under an attack you also pick the attack.
function wrongPlay(g, id, reason = 'not allowed', cards = []) {
  logger(`wrong move by ${nm(g, id)}: [${cards.map(label).join(', ') || 'no cards'}] | trend ${g.trend}, top card ${label(top(g))}` +
    `${g.pending ? `, attack of ${g.pending.amount}` : ''} | reason: ${reason}`);
  const extra = g.pending ? g.pending.amount : 0;
  g.pending = null;
  const drawn = drawInto(g, id, extra + WRONG_PLAY_PENALTY);
  setCurrent(g, seatFrom(g, id, 1));
  return fail(`Wrong move! You pick ${plural(drawn, 'card')} and your turn ends.`, {
    penalty: true,
    activity: `${nm(g, id)} made a wrong move because ${reason}. They picked ${plural(drawn, 'card')}`,
    shuffled: takeShuffled(g),
    sounds: [{ n: 'wrong' }],
  });
}

// ---------- seats, rounds and elimination ----------
// Take a player out of the seating order; their cards go back into the deck.
function dropSeat(g, id) {
  const idx = g.order.indexOf(id);
  if (idx === -1) return null;
  g.deck.push(...(g.hands[id] || []));
  shuffle(g.deck);
  delete g.hands[id];
  delete g.niko[id];
  g.order.splice(idx, 1);
  const len = g.order.length;
  const next = len ? (g.direction === 1 ? g.order[idx % len] : g.order[(idx - 1 + len) % len]) : null;
  return { next };
}

// More than MAX_HAND cards = out. Checked after every action.
function finalize(g, res) {
  if (g.status === 'over') return res;
  const out = g.order.filter((id) => g.hands[id].length > MAX_HAND);
  if (!out.length) return res;
  const names = [];
  for (const id of out) {
    names.push(nm(g, id));
    const seat = dropSeat(g, id);
    g.eliminated.push(id);
    if (g.current === id && seat.next) { g.pending = null; setCurrent(g, seat.next); }
  }
  const note = `${names.join(', ')} ${out.length > 1 ? 'are' : 'is'} out (more than ${MAX_HAND} cards)!`;
  res.activity = res.activity ? `${res.activity}. ${note}` : note;
  withSounds(res, ...names.map((n) => ({ n: 'out', target: n })));
  if (g.order.length <= 1) {
    g.status = 'over'; g.winner = g.order[0] || null; g.demand = null;
    res.over = g.winner ? { winner: g.winner, method: 'Last player standing' } : null;
  }
  return res;
}

// A player emptied their hand with a winning move: the player holding the most cards is out.
function endRound(g, winnerId, method) {
  const others = g.order.filter((id) => id !== winnerId);
  const most = Math.max(...others.map((id) => g.hands[id].length));
  const losers = others.filter((id) => g.hands[id].length === most);
  const loserNames = losers.map((id) => nm(g, id));
  for (const id of losers) { dropSeat(g, id); g.eliminated.push(id); }
  const roundNo = g.round;
  const winner = nm(g, winnerId);
  const detail = (g.lastMove && g.lastMove[winnerId] ? g.lastMove[winnerId] : []).map(label).join(' + ');
  logger(`WIN: ${winner} won round ${roundNo} by ${method}${detail ? ` with ${detail}` : ''}`);
  const outText = `${loserNames.join(', ')} ${losers.length > 1 ? 'are' : 'is'} out`;
  if (g.order.length <= 1) {
    g.status = 'over'; g.winner = winnerId; g.demand = null; g.pending = null;
    return ok({
      activity: `${winner} wins the round (${method}${detail ? `: ${detail}` : ''}). ${outText}. ${winner} wins the game!`,
      over: { winner: winnerId, method, detail },
      sounds: [{ n: 'roundWin', who: winner }],
    });
  }
  g.round++;
  dealRound(g, g.order);
  setCurrent(g, winnerId);
  return ok({
    activity: `${winner} wins round ${roundNo} (${method}${detail ? `: ${detail}` : ''})! ${outText}. Round ${g.round} begins`,
    roundOver: { winner, eliminated: loserNames, round: roundNo, method, detail },
    shuffled: true,
    sounds: [{ n: 'roundWin', who: winner }, ...loserNames.map((n) => ({ n: 'out', target: n }))],
  });
}

// A normal win ALWAYS pauses: the NEXT player gets a turn to oppose it by playing an Ace from their hand.
// Pick Card lets the win stand (free); any other card is a wrong move and the win stands too.
// Pausing every time means nobody can tell whether the next player holds an Ace.
function startWin(g, id, method) {
  const nextId = seatFrom(g, id, 1);
  g.status = 'oppose';
  g.oppose = { winner: id, responder: nextId, method };
  setCurrent(g, nextId);
  return ok({ activity: `${nm(g, id)} dropped their winning cards...`, sounds: [{ n: 'tension' }] });
}

function playWhileOpposing(g, id, cards, opts) {
  const o = g.oppose;
  const winner = o.winner;
  if (cards.every((c) => c.rank === 'A')) {
    removeFromHand(g, id, cards);
    const last = cards[cards.length - 1];
    g.trend = last.suit;
    delete g.niko[winner];
    const drawn = OPPOSED_WIN_PENALTY ? drawInto(g, winner, OPPOSED_WIN_PENALTY) : 0;
    g.oppose = null;
    g.status = 'playing';
    setCurrent(g, seatFrom(g, id, 1));
    return ok({
      activity: `${nm(g, id)} opposed the win with the ${label(last)}! ${nm(g, winner)} cannot win and the game continues` +
        (drawn ? ` (picks ${plural(drawn, 'card')})` : ''),
      shuffled: takeShuffled(g),
      sounds: [{ n: 'oppose' }],
    });
  }
  // Any other card is a wrong move: one penalty card, and the win stands.
  const drawn = drawInto(g, id, WRONG_PLAY_PENALTY);
  g.oppose = null;
  const res = endRound(g, winner, o.method);
  return {
    ...res, ok: false, penalty: true,
    message: `Wrong move! You pick ${plural(drawn, 'card')}.`,
    activity: `${nm(g, id)} made a wrong move and picked ${plural(drawn, 'card')}. ${res.activity}`,
    sounds: [{ n: 'wrong' }, ...(res.sounds || [])],
  };
}

function passWhileOpposing(g, id) {
  const o = g.oppose;
  g.oppose = null;
  const res = endRound(g, o.winner, o.method);
  res.activity = `${nm(g, id)} did not oppose. ${res.activity}`;
  return res;
}

// ---------- actions ----------
function playCards(g, id, cardIds, opts = {}) {
  if (g.status === 'over') return fail('The game is over.');
  if (g.status === 'demand') return fail('Wait for the double demand to finish.');
  if (g.current !== id) return fail('It is not your turn.');
  const hand = g.hands[id];
  const cards = [];
  const seen = new Set();
  for (const cid of cardIds || []) {
    const c = hand.find((x) => x.id === cid);
    if (!c || seen.has(cid)) return fail('One or more selected cards are not in your hand.');
    seen.add(cid);
    cards.push(c);
  }
  if (!cards.length) return fail('Select at least one card.');

  let res;
  const allAces = cards.every((c) => c.rank === 'A');
  if (g.status === 'oppose') res = playWhileOpposing(g, id, cards, opts);
  else if (cards[0].id === 'Spades-A' && cards.length > 1 && !allAces) res = doubleDemand(g, id, cards);
  else if (g.pending) res = playAgainstPending(g, id, cards, opts);
  else res = playNormal(g, id, cards, opts);
  return finalize(g, res);
}

function winAllowed(g, id, cards, move) {
  if (cards.length !== g.hands[id].length) return true; // not emptying the hand: nothing to check
  const calledAt = g.niko[id];
  return !!move.winning && calledAt !== undefined && calledAt < g.turn;
}

function playNormal(g, id, picked, opts) {
  const cards = questionsFirst(picked);
  const move = classify(g, cards);
  if (move.error) return wrongPlay(g, id, move.error, cards);

  // Separate the ability to play from the ability to win.
  const isLastCard = cards.length === g.hands[id].length;
  const calledAt = g.niko[id];
  const canWin = !isLastCard ||
    (move.winning && calledAt !== undefined && calledAt < g.turn);

  removeFromHand(g, id, cards);
  (g.lastMove = g.lastMove || {})[id] = cards.slice();

  const last = cards[cards.length - 1];
  let activity = `${nm(g, id)} played ${cards.map(label).join(', ')}`;
  let skip = 0;

  switch (move.type) {
    case 'ordinary':
    case 'question': g.trend = last.suit; break;

    case 'questionDrop': {
      g.trend = last.suit;
      const drawn = drawInto(g, id, 1);
      activity += ` with no answer and picks ${plural(drawn, 'card')}`;
      break;
    }

    case 'attack':
      if (move.changesTrend) g.trend = last.suit;
      g.pending = { amount: move.amount, from: id };
      activity += ` - next player picks ${move.amount}`;
      break;

    case 'jump':
      g.trend = last.suit;
      skip = move.n;
      activity += ` - skips ${plural(move.n, 'player')}`;
      break;

    case 'kick':
      g.trend = last.suit;
      if (move.n % 2 === 1) g.direction *= -1;
      activity += move.n % 2 === 1 ? ' - direction reversed' : '';
      break;

    case 'ace':
      g.trend = SUITS.includes(opts.trend) ? opts.trend : last.suit;
      activity += ` - trend is now ${g.trend}`;
      break;
  }

  if (g.hands[id].length === 0 && canWin) {
    return startWin(g, id, 'Niko Kadi');
  }

  // A final winning card without an earlier Niko call is accepted,
  // but the player cannot win and must continue playing.
  if (g.hands[id].length === 0 && isLastCard && move.winning) {
    activity += ` - ${nm(g, id)} cannot win because they didn't call Niko Kadi`;
  }

  refreshNiko(g, id);

  const SOUND = {
    ordinary: 'play',
    question: 'question',
    questionDrop: 'questionDrop',
    jump: 'jump',
    kick: 'kick',
    ace: 'ace'
  };

  const sound = move.type === 'attack'
    ? { n: 'attack', target: nm(g, seatFrom(g, id, 1)), big: move.amount >= 5 }
    : { n: SOUND[move.type] };

  setCurrent(g, seatFrom(g, id, 1 + skip));

  const res = ok({ activity, shuffled: takeShuffled(g) });

  return withSounds(
    res,
    sound,
    ...(move.type === 'questionDrop' ? [{ n: 'pick' }] : [])
  );
}

function playAgainstPending(g, id, cards, opts) {
  const p = g.pending;
  const allA = cards.every((c) => c.rank === 'A');
  const allK = cards.every((c) => c.rank === 'K');
  // Once an attack is running, ANY attack card (2, 3 or Joker, any colour) can be stacked.
  const stack = cards.every((c) => ATTACK_VALUE[c.rank] !== undefined);
  if (!allA && !allK && !stack) return wrongPlay(g, id, 'under an attack only an Ace, a King or attack cards (2, 3, Joker) are allowed', cards);
 
  removeFromHand(g, id, cards);
  const last = cards[cards.length - 1];
  let activity;
  if (allA) {
    // A normal Ace cancels the attack and loses its power: the trend becomes its own suit.
    // Only the Ace of Spades (double demand) also lets you choose the trend.
    g.pending = null;
    const hasSpades = cards.some((c) => c.id === 'Spades-A');
    g.trend = hasSpades && SUITS.includes(opts.trend) ? opts.trend : last.suit;
    activity = `${nm(g, id)} cancelled the attack with an Ace - trend is now ${g.trend}`;
  } else if (allK) {
    g.trend = last.suit;
    if (cards.length % 2 === 1) g.direction *= -1;
    activity = `${nm(g, id)} kicked the attack back`;
  } else {
    p.amount += cards.reduce((sum, c) => sum + ATTACK_VALUE[c.rank], 0);
    const lastSuited = [...cards].reverse().find((c) => c.suit);
    if (lastSuited) g.trend = lastSuited.suit;
    activity = `${nm(g, id)} stacked ${cards.map(label).join(', ')} - attack is now ${p.amount}`;
  }
  refreshNiko(g, id);
  const target = nm(g, seatFrom(g, id, 1));
  setCurrent(g, seatFrom(g, id, 1));
  return withSounds(ok({ activity, shuffled: takeShuffled(g) }),
    allA ? { n: 'cancel' } : allK ? { n: 'kickback', target } : { n: 'stack', target });
}

function drawCards(g, id) {
  if (g.status === 'oppose' && g.current === id) return passWhileOpposing(g, id);
  if (g.status !== 'playing') return fail('You cannot draw right now.');
  if (g.current !== id) return fail('It is not your turn.');
  const wasAttack = !!g.pending;
  const n = g.pending ? g.pending.amount : 1;
  const drawn = drawInto(g, id, n);
  g.pending = null;
  setCurrent(g, seatFrom(g, id, 1));
  return finalize(g, withSounds(ok({ activity: `${nm(g, id)} picked ${plural(drawn, 'card')}`, shuffled: takeShuffled(g) }),
    wasAttack ? { n: 'pickAttack', count: drawn } : { n: 'pick' }));
}

function declareNiko(g, id) {
  if (g.status !== 'playing') return fail('You cannot call Niko Kadi right now.');
  if (g.niko[id] !== undefined) return fail('You already called Niko Kadi.');
  if (!canClaim(g.hands[id])) return fail('You cannot call Niko Kadi yet.');
  g.niko[id] = g.turn;
  return ok({ activity: `${nm(g, id)} says NIKO KADI!`, sounds: [{ n: 'niko' }] });
}

// ---------- double demand (Ace of Spades) ----------
// A♠ + winning cards after a Niko Kadi call. It also cancels any attack and picks the trend for you.
function doubleDemand(g, id, cards) {
  const hand = g.hands[id];
  const calledAt = g.niko[id];
  const rest = cards.slice(1);
  if (cards.length !== hand.length || calledAt === undefined || calledAt >= g.turn || !isWinningSequence(rest)) {
    return wrongPlay(g, id, cards.length !== hand.length ? 'double demand needs the whole hand'
      : calledAt === undefined || calledAt >= g.turn ? 'double demand needs an earlier Niko Kadi call' : 'the cards after the Ace of Spades are not a valid winning move', cards);
  }
  g.pending = null; // the double demand cancels the attack
  removeFromHand(g, id, cards);
  (g.lastMove = g.lastMove || {})[id] = cards.slice();
  const last = rest[rest.length - 1];
  g.trend = rest[0].suit; // trend chosen to suit the winning cards
  g.status = 'demand';
  g.demand = { demander: id, card: { rank: last.rank, suit: last.suit }, phase: 'check', responder: null, passed: [] };
  const res = advanceDemand(g);
  res.activity = `${nm(g, id)} plays DOUBLE DEMAND and demands the ${label(last)}! ${res.activity || ''}`.trim();
  res.sounds = [{ n: 'doubleDemand' }, ...(res.sounds || [])];
  return res;
}

function opponentsInOrder(g, id) {
  const out = [];
  for (let s = 1; s < g.order.length; s++) out.push(seatFrom(g, id, s));
  return out;
}

function advanceDemand(g) {
  const d = g.demand;
  const opp = opponentsInOrder(g, d.demander);
  for (const oid of opp) {
    const h = g.hands[oid];
    const i = h.findIndex((c) => c.rank === d.card.rank && c.suit === d.card.suit);
    if (i !== -1) {
      const [c] = h.splice(i, 1);

      g.previousTopCard = top(g);
      g.recentPlay = [c];

      g.discard.push(c);
      g.trend = c.suit;
      const drawn = DOUBLE_DEMAND_PENALTY ? drawInto(g, d.demander, DOUBLE_DEMAND_PENALTY) : 0;
      delete g.niko[d.demander];
      g.demand = null;
      g.status = 'playing';
      setCurrent(g, seatFrom(g, d.demander, 1));
      return ok({
        activity: `${nm(g, oid)} dropped the ${label(c)} - the demand is met, so ${nm(g, d.demander)} cannot win and the game continues` +
          (drawn ? ` (picks ${plural(drawn, 'card')})` : ''),
        shuffled: takeShuffled(g),
        sounds: [{ n: 'demandMet' }],
      });
    }
  }
  const aceHolders = opp.filter((oid) => !d.passed.includes(oid) && g.hands[oid].some((c) => c.rank === 'A'));
  if (aceHolders.length) {
    d.phase = 'respond';
    d.responder = aceHolders[0];
    return ok({
      activity: `${nm(g, d.responder)} can answer with an Ace...`,
      prompts: [{
        to: d.responder, event: 'game:demand-respond',
        payload: {
          demander: nm(g, d.demander), card: d.card,
          aces: g.hands[d.responder].filter((c) => c.rank === 'A').map((c) => c.id),
        },
      }],
    });
  }
  const winner = d.demander;
  g.demand = null;
  const res = endRound(g, winner, 'Double Demand');
  res.activity = `Nobody could stop it. ${res.activity}`;
  return res;
}

// Cards that can still be demanded (not already played).
function availableDemandCards(g) {
  const used = new Set(g.discard.map(cardKey));
  const available = [];
  for (const s of SUITS) for (const r of RANKS) if (!used.has(`${r}|${s}`)) available.push(`${s}-${r}`);
  return available;
}

// The pop-up this player still owes an answer to (used when a player reconnects in the middle of a double demand).
function promptFor(g, id) {
  const d = g.demand;
  if (g.status !== 'demand' || !d) return null;
  if (d.phase === 'respond' && d.responder === id) {
    return {
      event: 'game:demand-respond',
      payload: { demander: nm(g, d.demander), card: d.card, aces: g.hands[id].filter((c) => c.rank === 'A').map((c) => c.id) },
    };
  }
  if (d.phase === 'choose' && d.demander === id) {
    return { event: 'game:demand-choose', payload: { available: availableDemandCards(g) } };
  }
  return null;
}

function demandRespond(g, id, data = {}) {
  const d = g.demand;
  if (g.status !== 'demand' || !d || d.phase !== 'respond' || d.responder !== id) return fail('You cannot respond right now.');
  if (data.action === 'ace') {
    const ace = g.hands[id].find((c) => c.id === data.aceId && c.rank === 'A');
    if (!ace) return fail('Choose one of your Aces.');
    removeFromHand(g, id, [ace]);
    g.trend = ace.suit;
    d.passed = [];
    d.phase = 'choose';
    const available = availableDemandCards(g);
    return ok({
      activity: `${nm(g, id)} answered with the ${label(ace)}! ${nm(g, d.demander)} must change the demand`,
      prompts: [{ to: d.demander, event: 'game:demand-choose', payload: { available } }],
      sounds: [{ n: 'counter' }],
    });
  }
  d.passed.push(id);
  const res = advanceDemand(g);
  res.activity = `${nm(g, id)} did not counter. ${res.activity || ''}`.trim();
  return res;
}

function demandChoose(g, id, data = {}) {
  const d = g.demand;
  if (g.status !== 'demand' || !d || d.phase !== 'choose' || d.demander !== id) return fail('You cannot choose a demand right now.');
  if (!SUITS.includes(data.suit) || !RANKS.includes(data.rank)) return fail('Pick a valid card.');
  if (g.discard.some((c) => c.rank === data.rank && c.suit === data.suit)) {
    return fail('That card has already been played. Demand a card still in the game.');
  }
  d.card = { rank: data.rank, suit: data.suit };
  d.passed = [];
  const res = advanceDemand(g);
  res.activity = `${nm(g, id)} now demands the ${label(d.card)}! ${res.activity || ''}`.trim();
  return res;
}

// ---------- leaving ----------
function removePlayer(g, id) {
  const name = nm(g, id);
  const seat = dropSeat(g, id);
  if (!seat) return ok({ activity: `${name} left` });
  if (g.status === 'over') return ok({ activity: `${name} left` });
  if (g.order.length <= 1) {
    g.status = 'over'; g.winner = g.order[0] || null; g.demand = null;
    return ok({ activity: `${name} left the game`, over: g.winner ? { winner: g.winner, method: 'Opponents left' } : null });
  }
  if (g.status === 'oppose') {
    const o = g.oppose;
    if (o.winner === id) {
      g.oppose = null; g.status = 'playing'; setCurrent(g, seat.next);
      return ok({ activity: `${name} left the game` });
    }
    if (o.responder === id) {
      g.oppose = null;
      const r = endRound(g, o.winner, o.method);
      r.activity = `${name} left. ${r.activity}`;
      return r;
    }
    return ok({ activity: `${name} left the game` });
  }
  if (g.status === 'demand') {
    const d = g.demand;
    if (d.demander === id) {
      g.demand = null; g.status = 'playing'; g.pending = null; setCurrent(g, seat.next);
      return ok({ activity: `${name} left - the double demand is cancelled` });
    }
    if (d.responder === id) { d.passed.push(id); const r = advanceDemand(g); r.activity = `${name} left. ${r.activity || ''}`; return r; }
    return ok({ activity: `${name} left the game` });
  }
  if (g.current === id) { g.pending = null; setCurrent(g, seat.next); }
  return ok({ activity: `${name} left the game` });
}

// ---------- presentation ----------
function label(c) { return c.rank === 'JOKER' ? `${c.color} Joker` : `${c.rank} of ${c.suit}`; }

function publicState(g) {
  return {
    topCard: top(g),
    previousTopCard: g.previousTopCard || null,
    recentPlay: g.recentPlay || [],
    currentTrend: g.trend,
    currentPlayer: nm(g, g.current),
    drawPileCount: g.deck.length, discardPileCount: g.discard.length,
    direction: g.direction, status: g.status, round: g.round,
    pending: g.pending ? { amount: g.pending.amount } : null,
    players: g.order.map((id) => ({
        id,
        username: nm(g, id),
        cardCount: g.hands[id].length,
        niko: g.niko[id] !== undefined
    })),

    eliminated: g.eliminated.map((id) => nm(g, id)),
  };
}

module.exports = {
  SUITS, RANKS, ORDINARY, QUESTION, MAX_HAND, createDeck, shuffle, startGame, playCards, drawCards,
  declareNiko, demandRespond, demandChoose, removePlayer, publicState, canClaim, isWinningSequence, setLogger, promptFor,
};
