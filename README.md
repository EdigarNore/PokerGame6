# Niko Kadi (multiplayer)

    npm install
    npm start          # http://localhost:3000
    npm test           # rules tests (node test.js)

Layout: `server.js` (rooms + sockets), `game.js` (all rules, no networking), `public/` (the only folder served to browsers).

## Rules as implemented
- Match the **trend** (suit) or the rank of the top card. Same-rank cards can be played together (tap Multi-select, then the cards in the order you want).
- **No hints.** The game never tells you what to play. A wrong move is simply punished: you pick 1 card and your turn ends (under an attack you also pick the whole attack).
- **Attack cards (2, 3, Joker)**: to START an attack the card must be the same **colour** as the last played card (red or black; Jokers have a colour too, and a Joker on top counts with its own colour). 2 = pick 2, 3 = pick 3, Joker = pick 5. Once an attack is running, **any attack card of any colour or kind** can be stacked (amounts add up).
- **Ace**: cancels an attack (trend becomes the Ace's own suit) or, in normal play, lets you choose the new trend. The **Ace of Spades** (double demand) cancels an attack AND lets you choose the trend.
- **King**: reverses direction (or kicks an attack back), so the previous player goes again. **J** jumps the next player.
- **Q / 8** are question cards and count as the SAME kind (like same rank): a question card can go on the trend, or on any other question card, e.g. a Q♦ on an 8♥. Stack them in any mix, then give an answer (4,5,6,7,9,10) of the suit of the LAST question card. With no answer you drop the card, pick 1 card and the next player plays.
- **Winning a round**: call "Niko Kadi" while you hold 5 cards or fewer and at least one winning card (4, 5, 6, 7, 9 or 10, or a Q/8 with its answer). Other cards (A, 2, 3, 8, J, K, Q, Joker) are supporting cards: they can help you get there (for example an Ace to change the trend, or two Jacks to skip players and get the turn back) but you can never finish on them. In a *later* turn, play your last cards as a winning move (the first one matching the trend). The call is dropped if you no longer hold a winning card, or if you pick up cards and go past 5: you then have to announce it again.
- **Opposing a win**: every time someone drops their winning cards the game pauses and the NEXT player gets a turn (so nobody can tell whether they hold an Ace). They select an Ace in their hand and press Play Card to oppose: the win is cancelled, the trend becomes that Ace's suit and the game continues. Pick Card (free) lets the win stand; any other card is a wrong move and the win stands.
- **Double demand (A♠)**: after calling Niko Kadi, play A♠ + your winning card(s). You win unless an opponent holds the demanded card (they drop it: you can't win and play continues) or counters with another Ace (you must then demand a different, unplayed card).
- **Rounds**: whoever wins a round stays in; the player(s) with the **most cards** are out, then a new round is dealt. Last player left wins the game.
- **After a game**: everyone chooses Play again or Leave game. A new game starts when all players still in the room choose Play again.
- **More than 11 cards = out** immediately; the others carry on. Players who are out can keep watching.

Tweak `WRONG_PLAY_PENALTY`, `OPPOSED_WIN_PENALTY` and `DOUBLE_DEMAND_PENALTY` (cards the demander picks when a demand is met; 0 by default) at the top of `game.js`.

## Sound
All sounds are generated in the browser (Web Audio), so there are no audio files. A calm theme plays in the menu and lobby and a
tenser one during the game; there are sound effects for playing cards, attacks (a heavier hit when YOU are the target), picking
cards, cancelling or kicking back an attack, jumps, question cards, aces, wrong moves, Niko Kadi, double demand, opposing a win,
round wins, being knocked out, winning and losing, plus a soft ping when it becomes your turn. The ♫ and 🔊 buttons switch the
music and the effects on and off (remembered between visits). Browsers only allow sound after the first click or tap.

## Staying connected (weak or lost networks)
- Your seat is saved in the browser tab. If the connection drops, the page reconnects by itself and puts you back in the same
  game with the same cards, even after a page refresh. Everyone else sees "Val lost connection. Waiting 47s..." and a RECONNECTING tag.
- The server holds your seat for 60 seconds (set `RECONNECT_GRACE_MS` on the host to change it). After that you are removed, as if
  you had left. Pressing "Leave Game" always removes you immediately.
- If it is the offline player's turn, the game waits for them until the time runs out. Voice chat reconnects with the same microphone.
- Slow networks are tolerated: the server waits up to 30 seconds for a late reply before treating a connection as dropped.
- Rooms live in the server's memory, so a server restart or redeploy ends all rooms (players are told when they come back).
- `npm test` runs the rule tests and the network-drop tests.

## Voice chat
- Voice joins automatically when you create or join a room. Your microphone starts **muted the very first time**; tap the 🎤 button (it is
  also in the lobby) to talk. After that the game remembers your choice, so a new room does not mute you again.
- Everyone sees who is in voice chat and who is muted (a small badge on their avatar). If you talk while muted, the game reminds you.
- The **i** button opens the **Voice check**: for each player it says whether you connect directly or through a relay, whether you can hear
  them, whether your voice is reaching them, and whether you or they are muted. "Copy this report" copies it so you can send it to someone.
- If a link drops or fails, the page retries by itself (up to 4 times) and tells you in plain words if it still cannot connect.
- If the browser blocks audio, tap anywhere on the page to start it.

### Voice self-repair (why voice no longer stays broken)
- Every few seconds the page asks the server who is really in voice chat. A connection to someone who is no longer there is removed,
  a missing one is created, and one that has been stuck for 20 seconds is rebuilt from scratch. Two players offering at the same
  moment are sorted out automatically. The player who joined voice later always starts the connection.
- Players are known to each other by a separate public voice id. The secret seat token (used to come back after a drop) is never sent
  to other players.
- The **Voice check** now also shows, per connection: the connection state, how many network paths were found (direct / STUN / relay),
  whether the relay could be reached, and the last problem. "Copy this report" includes all of it. `/api/ice` also shows
  `relayError` when the server could not load the relay settings.

### Fixing "it works sometimes" (turn on a relay / TURN server)
Voice goes straight between players. On some networks (often mobile data, and some home or campus Wi-Fi) that direct link cannot be made, so
voice works for some pairs of players and not others. A TURN relay fixes this by passing the voice through a server. On your host
(for example Render: Environment tab) set ONE of these, then redeploy:

1. `TURN_CREDENTIALS_URL` = the address your TURN provider gives you that returns the servers as JSON. Example with Metered:
   `https://YOURAPP.metered.live/api/v1/turn/credentials?apiKey=YOUR_KEY` (the server fetches it, so the key never reaches the page).
2. or `TURN_URL` (one or more `turn:` / `turns:` addresses, separated by commas) plus `TURN_USERNAME` and `TURN_CREDENTIAL`.

Open `https://your-site/api/ice` to check: it should show `"relay": true`. In the Voice check, a link that uses the relay says "through the relay".
To test the relay path on one device, run `localStorage.setItem("kadi.forceRelay", "1")` in the browser console and reload (remove it afterwards).
