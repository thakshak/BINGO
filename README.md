# BINGO

A serverless multiplayer **75-ball Bingo** game for 2-50 players. It uses the same networking design as
[OnlinePoker](https://github.com/thakshak/OnlinePoker): the **host's browser is the game server**, and everyone else
talks to it over **MQTT over WSS** (or `BroadcastChannel` for tabs in the same browser). There is no backend to run.

## How to play
1. Open the game, enter your name and click **Create table**. You get a 4-character table code.
2. Share the invite link (or the code). Friends open it, or type the code and click **Join**.
3. The host picks a win pattern (any line, four corners, letter X, blackout) and a calling speed (2.5s, 4s, 7s, or
   **Manual**, where the host presses *Call next number*), then clicks **Start game**.
4. Numbers appear on the ball and the 75-number board. Click cells on your card to daub them, or tick **Auto-daub**.
5. Press **BINGO!** when you have the pattern. The host's engine checks your card against the numbers it actually
   called, so your own daubs can't fake a win.
   - Valid claim: calling stops and anyone else with Bingo on that number has 1.5 seconds to claim too, so ties share the win.
   - False claim: you can't claim again for the next 2 calls.
6. After a round the host can **Play again** (new cards) or go **Back to lobby**. The host can also pause, resume and remove players.
7. Anyone can **Watch** a table as a spectator (no cards shown), e.g. on a TV: use *Copy watch link*.

Players who join mid-round get a card, but only numbers called after they sat down count for it.

**Keep the host's tab open.** If the host refreshes, the table is restored from a local snapshot and guests reconnect on their own.

## Local development
```bash
npm install
npm test                                  # engine unit tests (node:test)
npm run serve                             # serves ./docs on http://localhost:8080
npm run broker                            # optional: local MQTT broker on ws://localhost:8884
```
Two tabs in the same browser talk over BroadcastChannel, so you can try it with several tabs and no network.
To use the local broker instead of the public one, open `http://localhost:8080/?broker=ws://localhost:8884`.

Browser end-to-end check (host + guest + spectator in separate browser contexts, a false claim, guest refresh,
host refresh, a real win, kick), no internet needed:
```bash
npm i --no-save playwright
CHROME=/path/to/chrome node tools/e2e.js
```

## Deploy
The site is the static `docs/` folder. Push to `main`, then in **Settings → Pages** choose *Deploy from a branch*,
branch `main`, folder `/docs`. There is no build step.

## Architecture
| Piece | File | Role |
|---|---|---|
| Game engine | `docs/engine.js` | Cards, deck (crypto RNG), win patterns, rooms/players, phases, timers (`tick`), per-player views. No networking; also runs in Node for tests |
| Client | `docs/app.js` | Host/guest/spectator networking, rendering, controls |
| Dev tools | `tools/` | Static server, local MQTT broker, browser e2e script |

**Networking (host-authoritative, serverless):**
1. Every device connects to the public broker `wss://broker.emqx.io:8084/mqtt` with `mqtt.js`.
2. The host's browser runs `BingoEngine` and subscribes to `onlinebingo/<ROOM>/host`.
3. Guests publish `join` and commands (`start_game`, `claim_bingo`, `chat`, ...) to that topic.
4. After every change the host computes `viewForPlayer(id)` and publishes each player's private view only to
   `onlinebingo/<ROOM>/to/<PLAYER_ID>`, so cards never go to other players. Spectators get a card-less view on `/spectator`.
5. A 5-second heartbeat on `/heartbeat` carries `state_version`; clients that missed an update ask for a resync.
6. Tabs in the same browser use `BroadcastChannel("bingo-table-<ROOM>")` for instant local delivery.
7. Guests ping the host every 5 seconds; the host marks players offline after 15 seconds of silence. A player id is kept
   per browser, so a refresh or reopened link returns to the same seat and card.

The host's engine auto-calls numbers from a 500 ms tick, closes the claim window, and saves a snapshot to `localStorage`
after every change.

> **Fair play note:** the host's browser holds the deck and every card, so a technical host could read them in dev tools.
> That's fine for friendly games but not cheat-proof. Because the host is the server, the table ends if the host closes it.

### Commands (guest to host)
`join {player_id, display_name}`, `sync_request`, `ping`, `leave`, `chat {text}`, `claim_bingo`, and host-only
`start_game {pattern, interval_ms}`, `pause`, `resume_game`, `call_next`, `back_to_lobby`, `kick_player {target_id}`.
Host to guest: `state {view}`, `error {message}`, `kicked {message}`, `claim_result {ok, message}`.

## License
GPL-3.0, see [LICENSE](LICENSE).
