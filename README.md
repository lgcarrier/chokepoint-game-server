# Chokepoint local match server

The Phase 4 pilot runs Frimas Bomb Defusal (`frontenac/defusal`) in an authoritative Node process. Two browser windows join one 5v5 match. Eight scripted Tactical bots fill the other seats. Use this on a single trusted development machine.

## Run a match

Use Node 22.4 or newer. Keep the official game checkout beside this repository. Build the game with the Phase 3 adapter, then start the server.

```sh
cd ~/Developer/chokepoint-game
npm run build
cd ../chokepoint-game-server
npm ci
npm start
```

Open either address in Chrome, then click **Open second client**. Two separate windows let you see both viewpoints. The focused window receives the keyboard and mouse. The server starts the freeze countdown as soon as both are connected.

| Address | Starting seats | Scripted team split |
| --- | --- | --- |
| [Co-op](http://127.0.0.1:8769/coop) | OPS-0 and OPS-1 | Three OPS and five MRC |
| [Versus](http://127.0.0.1:8769/versus) | OPS-0 and MRC-1 | Four OPS and four MRC |

The host listens on IPv4 loopback. The default port is 8769. Set `PORT` to change it or `CHOKEPOINT_GAME_DIR` to specify the official game source directory. Rebuild the game and restart the server after changing the game code. Stop with Ctrl+C. To restart a match immediately, restart the host. Otherwise close both windows and allow 30 seconds for reservations to expire.

### Controls

| Key | Action |
| --- | --- |
| Click, mouse, left / right button | Capture pointer, aim, fire / secondary |
| Arrows, Enter, T | Aim, fire, secondary without pointer lock |
| WASD, Shift, C or Ctrl, Space | Move, walk, crouch, jump |
| E, R | Interact or hold to plant or defuse, reload |
| 1 / 2 / 3, G / H | Primary / pistol / knife, drop gun / C4 |
| 4 / 5 / 6 | Hold to prime a frag / flash / smoke grenade, release to throw |
| B / N, 7 / 8 / 9 / 0, comma / period | Auto-buy / rebuy, buy frag / flash / smoke / kit, primary / pistol ammo |
| Hold Tab, Esc | Show controls, release pointer |

## Repository boundary

The server reads the game build's `dist/engine/simulation/frimas.js` module directly. Both clients load that same build's assets, official map, Vintage actors, effects and first-person weapon renderer. The server adds its controller to the response for local matches only. No generated bundle, game assets, training code or private maps belong in this repository. The normal offline game needs no server package. The Phase 3 client uses the game's manual spectator presentation hooks. It predicts the controlled player’s movement without running a second match. Human rooms use the scripted policy and load no ML weights.

## Room and protocol

The Node host uses `ws` for the two local rooms. Static serving, fixed-step scheduling and seat ownership live here. The game owns input validation and simulation. This pilot uses a small explicit protocol so the browser can use its native WebSocket API. The earlier Colyseus experiment remains separate.

- Open `/socket` at the same origin. Send `{"type":"join","mode":"coop"}` or use `"versus"`. Seat assignment comes from the host. No third seat is available.
- The welcome message includes the assigned seat, a random reconnect token and the 60 Hz tick rate. The token stays in memory in that page. A reconnect sends it with the join message. A successful reconnect rotates the token. Reloading the page discards it.
- Send e.g. `{"type":"input","seq":1,"input":{"forward":1,"yaw":0,"fire":true}}`. Each sequence increases per connection. See the game controller API in `docs/frimas-headless.md` in the sibling checkout for field definitions. Stale sequences are ignored. The server validates each command against the assigned seat, then checks the full frame in the engine. The browser samples at 60 Hz. The queue holds up to six pending commands. When commands bunch up, identical held controls can be coalesced. A held input expires after 250 ms. Buy, drop and weapon selection are never repeated automatically.
- The room advances one fixed 1/60 s step at a time from a monotonic clock, with up to five catch-up steps per event loop pass. It sends a full presentation snapshot at 20 Hz, including the last applied sequence, server tick, score, poses, objective, events and the recipient's own equipment. Clients interpolate motion and show local camera turns immediately. The authoritative server resolves movement, firing, damage, equipment and round transitions.
- On a detected disconnect a scripted bot immediately inherits that actor. The room continues if both players leave. A slot stays reserved for 30 seconds, then becomes available. Once both reservations expire with no clients connected the room is discarded. A hidden page sends neutral input. Hiding a page alone does not transfer ownership.

## Phase 4 input and timing

At 60 Hz the browser transmits a sequence, movement and action inputs, and the tick of the last rendered remote scene. For example, `{"type":"input","seq":551,"viewTick":538.25,"input":{"forward":1,"fire":true}}` carries intent. The server decides which player acts, which queued command applies and when the world advances.

### Prediction and reconciliation

- Each recipient gets its own movement checkpoint, including velocity, crouch, held jump, last safe location, fall state and eye smoothing. Other players receive only the public pose.
- The local browser immediately steps the shared game movement controller against the built map. It assumes the most recently observed equipment and human blockers. Other actors remain interpolated between snapshots. Firing, damage, health, ammunition, purchases and objective progress are authoritative.
- At each snapshot, discard acknowledged commands, restore the complete checkpoint and replay each outstanding movement step once. The 20 Hz snapshot clock and 60 Hz simulation are independent of display refresh.
- The corrected physics pose takes effect immediately. Small visual residuals decay exponentially over 45 ms. Residuals greater than 75 cm snap immediately. Round changes, death, visibility loss and reconnection clear stale prediction. If 32 inputs are still pending the client pauses prediction until a covering acknowledgement arrives.

### Lag compensation

Each page echoes an unpredictable server probe. The server timestamps both ends on its own monotonic clock and smooths recent round trips. The client can supply a fractional render tick, but cannot set the rewind duration or claim a hit. Future ticks are rejected. Missing or expired timing, very old samples and unavailable history use live geometry.

The server allows measured round trip plus three ticks of interpolation and two of scheduling tolerance, capped at 15 ticks (250 ms). A ring of the last 16 completed poses interpolates position and animated hitbox height for human firearm traces. The shooter’s eye and aim, world cover, penetration, alive status, armor, damage and ammunition stay current. Knife, grenade and bot attacks use current geometry. The game clears the ring at round boundaries. Offline games leave history disabled.

## Verify

```sh
npm test
npm run test:browser
npm run test:browser -- --round --reconnect
npm run test:latency
npm run test:latency -- --stall 100
```

The tests bind ephemeral loopback ports. The browser checks require installed Chrome or `CHROME_EXECUTABLE`. They open two independent contexts, issue real key events, verify their assigned cameras and ammunition, compare same-tick poses and observe bot takeover. The optional longer check also exercises smoke and a co-op round transition. The reconnect option interrupts the versus browser connection and checks automatic seat recovery. Screenshots go to ignored `output/`. Socket tests cover isolation, rejection, stale controls, input expiry, both players leaving and successful token rotation on rejoin. Run the offline regression suite in the game checkout separately.

The latency harness delays both directions of two browser WebSockets in FIFO order. Default simulated round trips are 50, 100 and 200 ms with up to 8 ms jitter per leg. Change them with `--rtt 50,100,200 --jitter 8`. The optional stall holds the release command and subsequent packets for an additional interval. Reports in `output/latency.json` and `output/latency-stall.json` measure time from keypress to visible motion and first acknowledged frame, matching server poses, corrections, settled errors and rewind age. The event age at snapshot delivery can include up to three ticks after the historical ray was sampled. Run these checks without competing browser benchmarks for cleaner timings.

## Scope and limits

The local URLs are shared room selectors. There is no account authentication, invitation service, matchmaking, persistence, transport encryption or public listener. All ten poses and the bomb state reach both clients, including information behind cover. Enemy visibility filtering, load testing, packet loss and real internet latency testing remain open. Do not expose this development host on a network. The simulation retains Phase 2's simplified rifle optics and unavailable shield purchases. The client renders a spectator weapon and a reduced local HUD. Audio, feel and balance still need human playtesting.
