# Chokepoint match server

The Phase 5 private match pilot runs Frimas Bomb Defusal (`frontenac/defusal`) in an authoritative Node process. Two browser windows join one 5v5 match. Eight scripted Tactical bots fill the other seats. The default links work on a single development machine. This repository does not publish a service.

## Run a match

Use Node 22.4 or newer. Keep the official game checkout beside this repository. Build the game with the Phase 5 private spectator hook, then start the server.

```sh
cd ~/Developer/chokepoint-game
npm run build
cd ../chokepoint-game-server
npm ci
npm start
```

Open [Private matches](http://127.0.0.1:8769/) in Chrome. Choose **Co-op** or **Versus**, then **Create private match**. The language toggle switches between English and French.

- **Copy link** gives one guest up to five minutes to enter. Anyone with that link can use it once, so treat it as a secret. **New link** revokes the previous link immediately. **Open guest window** opens a second local client. The first freeze begins when both players connect. Waiting rooms expire after ten minutes.
- **Reconnect** in the same tab. The client automatically retries a dropped socket. Reloading also works while the tab has its session credential. Closing the tab or blocking session storage can prevent recovery. Upon detecting a disconnect, the server gives that actor to a scripted bot and reserves the seat for 30 seconds. An unclean disconnect may take up to two heartbeat intervals (about ten seconds) to detect.
- A returning player inherits the actor's current position, equipment and life state. The bot can spend money or die while in control. Both clients can be absent and the clock will still run until the last reservation expires. Hiding a tab releases controls while the connection remains open.
- **I** opens the host menu during play. After a guest's reservation expires the host can copy a new invitation for the vacant seat. The guest cannot replace the host. If the host stays away, the guest can finish with a bot in that seat. The host can cancel while waiting or confirm **End match** during play. Closing a window alone leaves the room available for reconnection.

For local regression tests the older shared addresses below still accept **Open second client**. These two rooms are independent of all private matches. Each mode uses the same starting seats in private and shared rooms.

| Address | Starting seats | Scripted team split |
| --- | --- | --- |
| [Co-op](http://127.0.0.1:8769/coop) | OPS-0 and OPS-1 | Three OPS and five MRC |
| [Versus](http://127.0.0.1:8769/versus) | OPS-0 and MRC-1 | Four OPS and four MRC |

The host listens on IPv4 loopback. The default port is 8769. Set `PORT` to change it or `CHOKEPOINT_GAME_DIR` to specify the official game source directory. Rebuild the game and restart the server after changing the game code. Ctrl+C stops the host and discards every room. For a fresh private match, cancel the existing one and go back to the launcher.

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
| Hold Tab, Esc | Show controls, close the host menu or release pointer |
| I | Manage private match as host |

## Repository boundary

The server reads the game build's `dist/engine/simulation/frimas.js` module directly. Both clients load that same build's assets, official map, Vintage actors, effects and first-person weapon renderer. The server injects its controller only on selected match pages. Private pages receive a marker to opt into the same rendering hook over HTTPS. No generated bundle, game assets, training code or private maps belong in this repository. The normal offline game needs no server package. The client uses the game's manual spectator presentation hooks. It predicts the controlled player’s movement without running a second match. Human rooms use the scripted policy and load no ML weights.

## Room and protocol

The Node host uses `ws` for private rooms and the two legacy local rooms. Static serving, fixed-step scheduling and seat ownership live here. The game owns input validation and simulation. This pilot uses a small explicit protocol so the browser can use its native WebSocket API. The earlier Colyseus experiment remains separate.

### Admission

All clients use the same-origin `/socket` endpoint. Every successful admission returns a welcome with the seat, mode, 60 Hz tick rate and a fresh reconnect credential. An active connection cannot be displaced. A transient `seatBusy` reply lets the browser retry while an old socket is timing out.

| Private message | Result |
| --- | --- |
| `{"type":"create","mode":"coop"}` or mode `versus` | Create a unique room, assign the host and issue the initial invitation. |
| `{"type":"join","room":"…","invite":"…"}` | Atomically consume the invitation and assign only the guest seat. |
| `{"type":"resume","room":"…","token":"…"}` | Resume a disconnected seat and rotate its token. |
| `{"type":"invite"}` | Host only. Replace the invitation if the guest seat is free. |
| `{"type":"cancel"}` | Host only. Invalidate the room and close its connections. |

The public room UUID grants no access. The link carries a random 32-byte secret in the fragment of `/invite/<mode>/<room>#<secret>`. The browser removes the fragment from the address bar and submits the secret in the first WebSocket message. Copying the resulting game page cannot admit a new player. The player token is scoped to the room in session storage. Invitations and tokens are excluded from shared snapshots and browser diagnostics. The host receives the remaining lifetime of any outstanding invitation on resume.

On loopback the older `{"type":"join","mode":"coop"}` and `versus` requests select shared rooms. Their reconnect token lives only in page memory and goes back in the join message. Reloading discards it.

### Play

- Send e.g. `{"type":"input","seq":1,"input":{"forward":1,"yaw":0,"fire":true}}`. Each sequence increases per connection. See the game controller API in `docs/frimas-headless.md` in the sibling checkout for field definitions. Stale sequences are ignored. The server validates each command against the assigned seat, then checks the full frame in the engine. The browser samples at 60 Hz. The queue holds up to six pending commands. When commands bunch up, identical held controls can be coalesced. A held input expires after 250 ms. Buy, drop and weapon selection are never repeated automatically.
- The room advances one fixed 1/60 s step at a time from a monotonic clock, with up to five catch-up steps per event loop pass. It sends a full presentation snapshot at 20 Hz, including the last applied sequence, server tick, score, poses, objective, events and the recipient's own equipment. Clients interpolate motion and show local camera turns immediately. The authoritative server resolves movement, firing, damage, equipment and round transitions.
- Private snapshots include `peerReserveMs`. A connected peer has value `null`, an unreserved seat has zero and a disconnected player has the remaining reservation time in milliseconds.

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

## Optional private HTTPS origin

For a trusted remote trial, provide a separate authenticated TLS reverse proxy on the same machine and set `CHOKEPOINT_PUBLIC_ORIGIN` to its exact HTTPS origin, for example `https://play.example.test`, without a path or trailing slash. This setting changes origin validation and disables legacy joins. Node still listens on loopback. Nothing in this checkout provisions a proxy, certificate, domain, identity provider or internet access.

Forward the whole origin to the same Node process, including WebSocket upgrades for `/socket`. Keep the original Host header and WebSocket Origin, and preserve fragments through any login flow. The server ignores forwarded headers for origin decisions. Use a dedicated origin for this trusted group. Origin checks alone do not authenticate users. Keep the development host off the public internet.

## Verify

```sh
npm test
npm run test:private
npm run test:private:tls
npm run test:browser
npm run test:browser -- --round --reconnect
npm run test:latency
npm run test:latency -- --stall 100
```

The private browser suite plays both modes with separate contexts, reloads the host and guest, tests a delayed socket close and a simulated page restoration and rejects a third browser with the consumed invitation. The TLS suite needs OpenSSL with `req -addext`. It maps a test name to loopback inside Chrome, pins an ephemeral certificate, checks HTTPS and WSS, renews the link and replaces a guest after a shortened reservation. It stubs clipboard writes and masks the invitation in the screenshot.

The tests bind ephemeral loopback ports. The browser checks require installed Chrome or `CHROME_EXECUTABLE`. They open two independent contexts, issue real key events, verify their assigned cameras and ammunition, compare same-tick poses and observe bot takeover. The optional longer check also exercises smoke and a co-op round transition. The reconnect option interrupts the versus browser connection and checks automatic seat recovery. Screenshots go to ignored `output/`. Socket tests cover isolation, rejection, stale controls, input expiry, both players leaving and successful token rotation on rejoin. Run the offline regression suite in the game checkout separately.

The latency harness delays both directions of two browser WebSockets in FIFO order. Default simulated round trips are 50, 100 and 200 ms with up to 8 ms jitter per leg. Change them with `--rtt 50,100,200 --jitter 8`. The optional stall holds the release command and subsequent packets for an additional interval. Reports in `output/latency.json` and `output/latency-stall.json` measure time from keypress to visible motion and first acknowledged frame, matching server poses, corrections, settled errors and rewind age. The event age at snapshot delivery can include up to three ticks after the historical ray was sampled. Run these checks without competing browser benchmarks for cleaner timings.

## Scope and limits

The pilot caps private rooms at four and simultaneous WebSockets at twelve. These are resource limits, not measured capacity. Rooms run in one Node process and disappear on restart. There is no built-in account authentication, matchmaking, TLS termination or public listener. All ten poses and the bomb state reach both clients, including information behind cover. Enemy visibility filtering, load testing, packet loss and real internet latency testing remain open. Do not expose this development host on a network. The simulation retains Phase 2's simplified rifle optics and unavailable shield purchases. The client renders a spectator weapon and a reduced local HUD. Audio, feel and balance still need human playtesting.
