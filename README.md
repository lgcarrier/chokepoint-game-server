# Chokepoint match server

**[Play solo](https://chokepoint.aidaredevils.chatgpt.site/)** · **[Play multiplayer](https://chokepoint-multiplayer.aidaredevils.chatgpt.site/)** · [Player manual](https://github.com/lgcarrier/chokepoint-game/blob/main/docs/player-manual.md)

Host a private game in your browser or on a Node.js server. All 31 official combat maps are available. Choose the mission first to see the matching maps.

| Mission | Maps |
|---|---|
| Both Bomb Defusal and Hostage Rescue | Abyss, Aurora, Bastion, Bayou, Béton, Caldera, Canopy, Cloister, Ferry, Frimas, Gorge, Kowloon, Line 42, Medina, Monsoon, Nightshift, Nocturne, Rig 09, Ruelle, Spillway, Sugar Shack, Switchback, Tarmac, Yokocho |
| Bomb Defusal only | Basilique, Chasm, Dry Dock, Isotope, Sandstone, Whiteout |
| Hostage Rescue only | [Marquee](http://127.0.0.1:8769/coop?map=marquee&variant=hostage) |

VIP Escort, single-round missions, Proving Grounds and installed map packs remain in Solo.

| Host | Who can play | How to start |
|---|---|---|
| [Browser](sites-browser/README.md) | Co-op, Versus or [Custom teams](sites-browser/README.md#phase-11-custom-teams) with 1–5 seats per side and optional bot fill | Select **Play multiplayer**, then **Create private match**. Keep the host tab open. |
| [Node.js](#run-a-match) | Two players and eight scripted bots in Co-op or Versus | Run the server locally. Open a second browser window or [invite a friend over the internet](#play-over-the-internet). |

The multiplayer link opens the public lobby. Matches are private. Send each guest their own single-use invitation link. In the browser lobby, choose your operator and select **Ready**.

[Run a match](#run-a-match) · [Game source](https://github.com/lgcarrier/chokepoint-game) · [Bot training](https://github.com/lgcarrier/chokepoint-game-ml) · [Controls](#controls) · [Verify](#verify)

## Run a match

Use Node.js 22.4 or later. Clone the game and server into the same parent directory. If you already have both checkouts, skip the two clone commands and start in their parent directory.

```sh
git clone https://github.com/lgcarrier/chokepoint-game.git
git clone https://github.com/lgcarrier/chokepoint-game-server.git
cd chokepoint-game
npm run build
cd ../chokepoint-game-server
npm ci
npm start
```

Open [Private matches](http://127.0.0.1:8769/) in Chrome. Choose a mission, a map and **Co-op** or **Versus**, then **Create private match**. Guests and spectators follow the host’s map and mission automatically. The language toggle switches between English and French.

- **Copy link** gives one guest up to five minutes to enter. Anyone with that link can use it once, so treat it as a secret. **New link** revokes the previous link immediately. **Open guest window** opens a second local client. The first freeze begins when both players connect. Waiting rooms expire after ten minutes.
- **Reconnect** in the same tab. The client automatically retries a dropped socket. Reloading also works while the tab has its session credential. Closing the tab or blocking session storage can prevent recovery. Upon detecting a disconnect, the server gives that actor to a scripted bot and reserves the seat for 30 seconds. An unclean disconnect may take up to two heartbeat intervals (about ten seconds) to detect.
- A returning player inherits the actor's current position, equipment and life state. The bot can spend money or die while in control. Both clients can be absent and the clock will still run until the last reservation expires. Hiding a tab releases controls while the connection remains open.
- **I** opens the host menu during play. After a guest's reservation expires the host can copy a new invitation for the vacant seat. The guest cannot replace the host. If the host stays away, the guest can finish with a bot in that seat. The host can cancel while waiting or confirm **End match** during play. Closing a window alone leaves the room available for reconnection.

### Hostage Rescue

Choose **Hostage Rescue** to see maps with a rescue layout in the matching game build. Existing links default to Bomb Defusal. On local servers, [Frimas co-op](http://127.0.0.1:8769/coop?variant=hostage) and [Sugar Shack co-op](http://127.0.0.1:8769/coop?map=sugar-shack&variant=hostage) open separate rooms from Defusal.

On [Abyss](http://127.0.0.1:8769/coop?map=abyss&variant=hostage), escort the lab and restaurant staff to the ticket atrium. On [Yokocho](http://127.0.0.1:8769/coop?map=yokocho&variant=hostage), bring two people from the arcade and two from the karaoke hall to the south taxi stand. On [Caldera](http://127.0.0.1:8769/coop?map=caldera&variant=hostage), escort both hostages from the village square to the harbor landing. On [Aurora](http://127.0.0.1:8769/coop?map=aurora&variant=hostage), guide both researchers from the snowcat pad through the heated trench to the north bunker.

On Medina, [Bomb Defusal](http://127.0.0.1:8769/versus?map=medina) opens on Spice Alley. The bomb sites are the tannery roofs and the dye vats. [Hostage Rescue](http://127.0.0.1:8769/coop?map=medina&variant=hostage) opens on the riad courtyard. Escort both hostages to the south gate.

On [Monsoon](http://127.0.0.1:8769/coop?map=monsoon&variant=hostage), escort the two guests from the spa to the arrival pier. In [Bomb Defusal](http://127.0.0.1:8769/versus?map=monsoon), defend the infinity pool and spa. Both modes open on the resort’s stormy lagoon.

On **Frimas**, escort two people from the Bastion and two from the ballroom to the vans at Le P’tit Grelot. On **Sugar Shack**, escort four people from the dining hall to the vans at the grove entrance. Each room draws its own cast of four per round from ten regulars and a rare guest. Players, spectators and returning teammates share the same draw.

Spec-Ops hold **E** for 0.6 seconds to escort a hostage. Under fire, stay close while they take cover. If they lose sight of you for three seconds more than six metres away, look for **H!** and hold **E** again to reassure them. A teammate or bot can recover the group. The host applies the [same rules as Solo](https://github.com/lgcarrier/chokepoint-game/blob/main/docs/hostage-rescue.md).

Run `npm run test:rescue` to check the lobby and compare the host’s cast with the sprites drawn by two Chrome clients on Frimas, Sugar Shack, Caldera, Aurora, Monsoon, Medina and Marquee. The server and browser worker both read the built game catalog.

### Choosing visibility

**Co-op** and the default **Versus** option are for trusted friends. All ten poses can reach a player’s browser and the host may invite one spectator. In **Versus**, check **Limited visibility** before creating the room to withhold hidden opponents' poses, weapons, private objective details and associated events. The server uses existing map and smoke sight tests. The public scoreboard stays available. A dead player can follow surviving teammates. Their combined lines of sight determine what the client receives. Separate spectator invitations and QR codes are disabled for this room, including after reconnect. To enforce this for every private versus room started with `npm start`, set `CHOKEPOINT_FAIR_PLAY=1`.

This is a visibility filter for a private trial. It can suppress offscreen audio cues and delay reveals until the next snapshot. It does not prove a player is using an unmodified client. Assess sound, peeking and timing with a friend before using the mode competitively.

### Spectating a private match

**After elimination**, the camera follows a living teammate in first person. Press **V** to switch to third person. You can follow any surviving teammate, including bots. If your target dies, the camera moves to the next teammate. If nobody survives, the camera holds until the next round. Your own view returns on respawn. Click inside the game to recapture the mouse.

**To invite a spectator**, choose **Create spectator link** in the waiting room or press **I** as host during play. Copy the link in the Spectator section. Send it privately to one trusted viewer. The viewer starts in first person and can see both teams, live positions and equipment, including behind cover. The stream has no spectator delay. The two player seats and eight bots remain unchanged. On the internet, the viewer clicks **Watch match**. Use separate browser profiles when testing both remote roles on the same machine.

**To watch on a phone**, scan the QR code in the host's spectator section, open the link, then tap **Watch match**. Scanning alone leaves the link available until someone accepts it. Keep the QR code private like the link. The host browser renders it locally for HTTPS invitations. A loopback-only address cannot work from a second device, so it has no code.

On touch screens, use the arrows to switch players. In third person, drag to orbit. In free flight, drag to look around. Tap the scene to hide or restore the controls, or to close the scoreboard. Select **Both teams** and **Free flight** to move with the **Forward** and **Back** buttons. Mobile viewing requires WebGL 2 and downloads the same map assets as desktop.

The spectator link expires after five minutes or when the room expires. The viewer can reconnect for 30 seconds after disconnection. **Revoke access** immediately invalidates the pending invitation or disconnects the viewer. Create another link to replace them. Spectators cannot start the simulation, keep a room alive, play a character or manage the match.

For local regression tests the older shared addresses below still accept **Open second client**. Add a map ID to the URL, for example [Versus on Sugar Shack](http://127.0.0.1:8769/versus?map=sugar-shack). Each map and mode has a separate shared room, independent of private matches. Each mode uses the same starting seats in private and shared rooms.

| Address | Starting seats | Scripted team split |
| --- | --- | --- |
| [Co-op](http://127.0.0.1:8769/coop) | OPS-0 and OPS-1 | Three OPS and five MRC |
| [Versus](http://127.0.0.1:8769/versus) | OPS-0 and MRC-1 | Four OPS and four MRC |

The host listens on IPv4 loopback. The default port is 8769. Set `PORT` to change it or `CHOKEPOINT_GAME_DIR` to specify the official game source directory. Rebuild the game and restart the server after changing the game code. Ctrl+C stops the host and discards every room. For a fresh private match, cancel the existing one and go back to the launcher.

## Play over the internet

Build the game and install the server dependencies [as above](#run-a-match). Run the command below from `chokepoint-game-server`. For a temporary trial the host also needs [Cloudflare's cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/). The command accepts a `CLOUDFLARED` executable path, then looks for `.cache/cloudflared` in this checkout and finally checks PATH. The guest only needs a desktop browser with WebGL 2, cookies and JavaScript enabled.

```sh
npm run internet
```

1. Wait for the local launcher address in the terminal. A [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) assigns a temporary guest hostname. DNS propagation may take a couple of minutes. Keep this computer awake. Use a different `PORT` if the local server is already running.
2. Open [the local host launcher](http://127.0.0.1:8769/) on this machine. Check that the hint says **Internet match**. Choose a mission, a map and **Co-op** or **Versus**, then **Create private match**. Guests and spectators follow the host’s map and mission automatically.
3. Use **Copy link** and send the complete HTTPS link directly to your friend. The first holder to click **Join match** within five minutes gets guest access. Preview requests alone cannot spend the link. Use **New link** if it was forwarded, stripped of its fragment or lost. This also revokes a pending download. End the match if an unintended guest has already joined.
4. Your friend opens the link, chooses a language and clicks **Join match**. Allow time for the first load. Local checks saw roughly 84–87 MB of source resources, depending on language and actions. The host's upload speed and tunnel quality affect loading. The game starts when both sockets are ready. Use the same browser profile to reconnect. The 30-second reservation starts on detected disconnect after joining.
5. Press **I** to replace a guest after the reservation expires or to end the match. To shut down the whole temporary host use Ctrl+C or run `npm run internet:stop` in another terminal in this directory with the same `PORT`. The connector also stops after two hours without a room. A restart creates a new guest hostname and discards all rooms.

Your computer runs the match simulation. Cloudflare terminates HTTPS and relays [WebSocket traffic](https://developers.cloudflare.com/network/websockets/). The temporary URL is meant for development trials. A tunnel interruption, sleep or process exit can disconnect both players. There is no automatic match persistence or built-in account identity check. Each link is a bearer credential for one trusted recipient. Keep links out of public messages, screenshots, issue reports and logs.

### Guest access

- Only the second loopback listener is forwarded. Before admission it serves the generic invitation shell, two entry resources and a small, rate-limited `POST /admit`. Requests must use the configured hostname. Admission and WebSocket upgrades require the exact HTTPS Origin.
- The invitation screen removes the fragment immediately. A click redeems the secret in a same-origin POST, atomically consuming it. The response sets a random [host-only cookie](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie) with `Secure`, `HttpOnly`, `Path=/` and `SameSite=Strict`. The browser gets up to five minutes to load the guest page, bounded by the room's lifetime.
- Only the canonical game URL for the selected map and the resources listed in `src/frimas-assets.mjs` are available to that guest. Shared renderer helpers, both languages and on-demand equipment remain available. Cached resources require authorization before revalidation. The gateway denies the host menu routes, unrelated playable scenes, training files, map packages and arbitrary filesystem paths.
- A guest connects to `wss://<guest-host>/socket` with the cookie and sends `{"type":"guest","room":"…","protocol":7,"build":"…"}`. The server selects or resumes the exact role and room bound to the cookie. A viewer uses the same handshake with a separate grant. A profile with a valid grant cannot redeem another invitation until the first grant expires or is revoked. The reconnect token stays in the Node process. The guest can neither create rooms nor use the host's invite and cancel commands. Cancellation, expiry or replacement revokes access. Already downloaded files remain on the guest's device.
- For a managed proxy, set `CHOKEPOINT_GUEST_ORIGIN` to an exact HTTPS origin without a trailing slash and run `npm start`. Forward that origin's HTTP and WebSocket requests only to `127.0.0.1:8770` (`CHOKEPOINT_GUEST_PORT`) preserving Host and Origin. Keep the host port private. This option is separate from the older trusted proxy mode and does not start a tunnel.

### Hosting alongside Sites

The hosted multiplayer game runs the simulation in a [Web Worker in the host’s browser](sites-browser/README.md). The [Sites relay](sites-relay/README.md) carries messages when a direct connection is unavailable. The example below is for operators who want to run a separate Node.js server.

For an always-on private trial, use a dedicated Node process with a matching game build. This example uses a placeholder hostname and assumes the server and official game are installed as sibling directories on the same machine. Keep releases immutable during a match. Stop admitting new matches and let current players finish before upgrading both checkouts together. No Cloudflare tunnel is required for this configuration.

```sh
# On the match host, in chokepoint-game-server, after building the game
npm ci --omit=dev
CHOKEPOINT_GUEST_ORIGIN=https://play.example.com CHOKEPOINT_GUEST_PORT=8770 PORT=8769 npm start
```

1. Run under a dedicated user. Keep both Node listeners on loopback. Use a TLS reverse proxy on the same host to route only the guest hostname to `127.0.0.1:8770`. Preserve the original Host and Origin, WebSocket upgrades, cookie attributes and cache controls. Disable shared caching and keep credentials, request bodies and invitation links out of logs. Never publish port 8769.
2. From the owner’s computer, use `ssh -NT -L 127.0.0.1:8769:127.0.0.1:8769 owner@match-host`. Open [the host launcher](http://127.0.0.1:8769/) on that computer. Leave the forwarding session connected while playing. If the local port is occupied, select a different `PORT` for the host and match it at both ends of the SSH forwarding command. The host validates the exact origin.
3. Verify a fresh guest sees only the invitation screen, then try a player link in a separate profile. Check admission, bot takeover, reconnect, denial of an already used link and spectator revocation. Test limited versus separately. Verify solo can launch while the match host is stopped. Test on two actual networks before relying on the service.
4. Start with one room. Record server tick p99, effective Hz, missed ticks, CPU, memory, traffic, reconnections and snapshot age. Benchmark on the intended hardware before increasing concurrency. A restarted process loses rooms and invalidates grants. Keep the previous pair of releases for rollback when the host is empty.

Based on the Phase 7 accelerated runs, two player streams together used about 0.94 GB per hour for trusted co-op and 0.60 GB for limited versus in outbound JSON. Add asset downloads, spectators, framing and TLS overhead. For a short trial, you can use your own computer and a temporary tunnel.

### Controls

Press **Esc** or select **Menu** for the match menu. The clock, opponents and teammates keep moving. You can still take damage. Use **Back to match** or **Esc** to return to play. With the buy menu, radio or a submenu open, **Esc** backs out one level first.

* A guest can confirm **Leave match**. A bot takes over and the seat opens for a fresh invitation.
* A viewer can confirm **Stop watching** to free the spectator slot.
* The host can select **Manage match** for invitations or **End match** to disconnect everyone after confirmation.

Leaving takes you to the lobby. The invitation-only HTTPS gateway has no lobby and shows a safe-to-close message instead. A network interruption still reserves your seat for reconnection.

Once both players are in the match, click inside the game to aim. Closing the buy menu with B or Esc immediately restores mouse aim. If the browser blocks capture, you can aim within the window. Moving with WASD or pressing a mouse button retries capture while performing that action. Use the arrow keys to turn if you reach the edge of the window. When testing two clients on one computer, only the focused window receives keyboard and mouse input.

| Key | Action |
| --- | --- |
| Click, mouse, left button | Capture pointer, look around, fire |
| Right button | Hold to aim, release to lower. Tap to cycle sniper zoom or stab with the knife. |
| T | Attach or remove the suppressor (Covert .45 in 3 s, Kestrel M4 in 2 s), toggle burst or change optics. Aim first for the Bauer A-77 and Kron 552. |
| Arrows, Enter | Turn and fire without pointer lock |
| WASD, Shift, Ctrl, Space | Move, walk, hold to crouch, jump. Crouch in midair to tuck. Release before touching down to land standing if there is room. |
| E, R | Interact or hold to plant or defuse, reload |
| 1 / 2 / 3 | Primary / pistol / knife |
| 4 / 5 | Cycle frag, flash and smoke / draw C4 if carrying it. Hold fire to prime and release to throw. Hold E or fire at a site to plant C4. |
| Mouse wheel, Q | Cycle carried items, instantly return to the last held item |
| G or Backspace, H | Drop held weapon, drop C4 |
| Z / X / C, middle click | Team radio menus, contextual ping on a visible opponent or objective. Hold Tab and press R to mute or restore team radio. |
| B or P, O | Open or close the buy menu, open Equipment |
| F1 / F2 | Auto-buy / rebuy |
| 7 / 8 / 9 / 0, comma / period with menus closed | Buy frag / flash / smoke / kit, buy one primary / pistol ammo pack |
| F3 | Open options for graphics, sound, mouse, field of view, fullscreen where supported, weapon switching and radio. |
| F6 | Toggle FPS, round trip, server tick rate, p99 step cost, snapshot age and prediction diagnostics. |
| Hold Tab | Show both teams, round scores, kills, deaths and objective points. While alive, expand the radar too. |
| M, hold Alt, U | Switch between hybrid and retro radar, expand the radar, activate a Spec-Ops drone scan in hybrid mode |
| Hold F4 | Show controls |
| Esc | Open the match menu, step back or resume |
| I | Manage private match as host |
| Space, Shift + Space while watching | Follow the next or previous living player |
| V, H while watching | Switch cameras, hide or restore the HUD |
| Drag, scroll in third person | Orbit the player, change camera distance |
| WASD, E / Q in free flight | Fly, rise / descend. Drag to look and scroll to adjust speed. Only an invited spectator with **Both teams** selected can fly. |

### Buy menu

At spawn during buy time, press **B** to check each teammate’s cash and primary weapon. Choose a category and item by number or mouse, or use the arrow keys and **Enter**. For example, **B → 8 → 1** buys a vest. The preview shows your balance after the purchase. The shield and night vision stay unavailable in multiplayer.

**Right-click** an unused purchase or repeat its item number to refund it while the **+** amount is visible. Left-click to buy a second flash. **6** and **7** fill primary and pistol reserves up to your budget.

**Left**, **Backspace** or **Esc** returns to the categories. **B** or **0** closes the menu from any category. Closing resumes mouse aim.

## Repository boundary

The server reads the game build's `dist/engine/simulation/frimas.js` module directly. Both clients load that same build's assets, official map, Vintage actors, effects and first-person weapon renderer. The server injects its controller only on selected match pages. Private pages receive a marker to opt into the same rendering hook over HTTPS. No generated bundle, game assets, training code or private maps belong in this repository. The normal offline game needs no server package. The client uses the game's manual spectator presentation hooks. It predicts the controlled player’s movement without running a second match. Human rooms use the scripted policy and load no ML weights.

## Room and protocol

The Node host uses `ws` for private rooms and the two legacy local rooms. Static serving, fixed-step scheduling and seat ownership live here. The game owns input validation and simulation. This pilot uses a small explicit protocol so the browser can use its native WebSocket API. The earlier Colyseus experiment remains separate.

### Version check

The match server reads the build ID from `dist/engine/start.js` when it starts. The shared simulation must export `FRIMAS_PROTOCOL = 7`. Match pages include the expected protocol and build. The browser checks them against its local controller and `window.CPGameplayBuild` before connecting. Include `"protocol":7` and `"build":"<20 lowercase hex digits>"` on **every first socket message**, including local tests, guest, watch and resume. The server rejects a mismatch before assigning seats or rotating reconnect credentials. The earlier HTTPS redemption step still consumes the single-use internet invitation. Keep the guest cookie and reload in the same profile. If the host rebuilt files in place, restart the server with matching files once the room is empty.

### Local and trusted proxy admission

All clients use the same-origin `/socket` endpoint. Every successful admission returns a welcome with the seat, mode, 60 Hz tick rate and a fresh reconnect credential. An active connection cannot be displaced. A transient `seatBusy` reply lets the browser retry while an old socket is timing out.

Every welcome includes `mapId`. Omitting `mapId` on admission selects Frimas (`frontenac`). The client sends the same map and mission on create, join, watch, resume and HTTPS guest admission. Omitting `variant` selects Bomb Defusal. A map must support the requested mission, so Marquee always requires `variant=hostage`. Invitations carry the public map ID before the fragment, for example `/invite/coop/<room>?map=gorge#<secret>`. A different map cannot claim the seat.

The table omits the two version fields on opening messages. For limited visibility use `"mode":"versus","fairPlay":true` when creating the room.

| Private message | Result |
| --- | --- |
| `{"type":"create","mode":"coop"}` or mode `versus` | Create a unique room, assign the host and issue the initial invitation. |
| `{"type":"join","room":"…","invite":"…"}` | Atomically consume the invitation and assign only the guest seat. |
| `{"type":"resume","room":"…","token":"…"}` | Resume a disconnected seat and rotate its token. |
| `{"type":"invite"}` | Host only. Replace the invitation if the guest seat is free. |
| `{"type":"inviteSpectator"}` | Host only. Create a distinct one-use viewing link and replace any viewer. |
| `{"type":"watch","room":"…","invite":"…"}` | Consume the viewer invitation and subscribe with `role: "spectator"` and `seat: null`. |
| `{"type":"revokeSpectator"}` | Host only. Remove viewer access without closing either player socket. |
| `{"type":"leave"}` | A guest or spectator gives up their own slot immediately. The server replies with `closed` and reason `left`. A dropped socket without this message keeps the reconnect window. |
| `{"type":"cancel"}` | Host only. Invalidate the room and close its connections. |

The public room UUID grants no access. The link carries a random 32-byte secret in the fragment of `/invite/<mode>/<room>#<secret>`. The separate spectator URL uses `/watch/<mode>/<room>#<secret>`. The browser removes the fragment from the address bar and submits the secret in the first WebSocket message. Copying the resulting game page cannot admit a new player. The player token is scoped to the room in session storage. Invitations and tokens are excluded from shared snapshots and browser diagnostics. The host receives the remaining lifetime of any outstanding invitation on resume.

On loopback the older `{"type":"join","mode":"coop"}` and `versus` requests select shared rooms. Their reconnect token lives only in page memory and goes back in the join message. Reloading discards it.

### Play

- Send e.g. `{"type":"input","seq":1,"input":{"forward":1,"yaw":0,"fire":true}}`. Each sequence increases per connection. See the [game controller API](https://github.com/lgcarrier/chokepoint-game/blob/main/docs/frimas-headless.md#phase-2-human-controllers) for field definitions. Stale sequences are ignored. The server validates each command against the assigned seat, then checks the full frame in the engine. The browser samples at 60 Hz. The queue holds up to six pending commands. When commands bunch up, identical held controls can be coalesced. A held input expires after 250 ms. Purchases, refunds, radio calls, drops and weapon selection are never repeated automatically.
- The room advances one fixed 1/60 s step at a time from a monotonic clock, with up to five catch-up steps per event loop pass. It sends a full presentation snapshot at 20 Hz, including the last applied sequence, server tick, score, poses, objective, events and the recipient's own equipment. Clients interpolate motion and show local camera turns immediately. The authoritative server resolves movement, firing, damage, equipment and round transitions.
- An eliminated player receives `observation` loadouts for teammates only. The invited spectator receives these for both teams. The camera uses the game’s existing spectator renderer and local controls. The server sends no player acknowledgments or prediction state to the viewer and rejects gameplay messages from that socket.
- Private player snapshots include `peerReserveMs`. A connected peer has value `null`, an unreserved seat has zero and a disconnected player has the remaining reservation time in milliseconds.

## Input and timing

At 60 Hz the browser transmits a sequence, movement and action inputs, and the tick of the last rendered remote scene. For example, `{"type":"input","seq":551,"viewTick":538.25,"input":{"forward":1,"fire":true}}` carries intent. The server decides which player acts, which queued command applies and when the world advances.

### Prediction and reconciliation

- Each recipient gets its own movement checkpoint, including velocity, crouch, held jump, last safe location, fall state and eye smoothing. Other players receive only the public pose.
- The local browser immediately steps the shared game movement controller against the built map. It assumes the most recently observed equipment and human blockers. Other actors remain interpolated between snapshots. Firing, damage, health, ammunition, purchases and objective progress are authoritative.
- At each snapshot, discard acknowledged commands, restore the complete checkpoint and replay each outstanding movement step once. The 20 Hz snapshot clock and 60 Hz simulation are independent of display refresh.
- The corrected physics pose takes effect immediately. Small visual residuals decay exponentially over 45 ms. Residuals greater than 75 cm snap immediately. Round changes, death, visibility loss and reconnection clear stale prediction. When connected to a Node.js server, the client pauses prediction at 32 pending inputs until a covering acknowledgement arrives. On Sites, the [client](public/reconciliation.js) can raise this limit to 48 based on observed latency.

### Lag compensation

Each page echoes an unpredictable server probe. The server timestamps both ends on its own monotonic clock and smooths recent round trips. The client can supply a fractional render tick, but cannot set the rewind duration or claim a hit. Future ticks are rejected. Missing or expired timing, very old samples and unavailable history use live geometry.

The server allows measured round trip plus three ticks of interpolation and two of scheduling tolerance, capped at 15 ticks (250 ms). A ring of the last 16 completed poses interpolates position and animated hitbox height for human firearm traces. The shooter’s eye and aim, world cover, penetration, alive status, armor, damage and ammunition stay current. Knife, grenade and bot attacks use current geometry. The game clears the ring at round boundaries. Offline games leave history disabled.

## Older authenticated shared HTTPS origin

This Phase 5 mode exposes the host launcher as well as guest pages. Use it only with a separate identity gate. For a fully trusted group, provide a separate authenticated TLS reverse proxy on the same machine and set `CHOKEPOINT_PUBLIC_ORIGIN` to its exact HTTPS origin, for example `https://play.example.test`, without a path or trailing slash. This setting changes origin validation and disables legacy joins. Node still listens on loopback. Nothing in this checkout provisions a proxy, certificate, domain, identity provider or internet access.

Forward the whole origin to the same Node process, including WebSocket upgrades for `/socket`. Keep the original Host header and WebSocket Origin, and preserve fragments through any login flow. The server ignores forwarded headers for origin decisions. Use a dedicated origin for this trusted group. Origin checks alone do not authenticate users. Keep the development host off the public internet.

## Verify

Run these checks in `chokepoint-game-server` after building the game and installing dependencies. The browser checks use Google Chrome. Run the soak separately from browser benchmarks so they do not compete for CPU time.

```sh
npm test
npm run test:phase7
npm run test:menu
npm run test:soak
npm run test:private
npm run test:private -- --map line42 --mode coop
npm run test:private:tls
npm run test:internet
npm run test:internet -- --map sugar-shack --mode coop
npm run test:spectate
npm run test:spectate -- --mode coop
npm run test:aim
npm run test:stance
npm run test:hud
npm run test:hud -- --mode versus --round
npm run test:browser
npm run test:browser -- --round --reconnect
npm run test:latency
npm run test:latency -- --stall 100
```

For the hosted multiplayer code, run the [browser host and relay checks](sites-browser/README.md#build-and-test) locally.

```sh
node --test sites-browser/*.test.mjs sites-relay/*.test.mjs
node sites-browser/build.mjs
node sites-browser/test.mjs
```

The `test:menu` browser check uses three Chrome profiles and real invitations. It verifies the live match clock, input release and mouse recapture, settings persistence, replacement players and spectators, and a host ending the match. With the local multiplayer Site preview running, use `node sites-browser/site-menu.mjs` to exercise the browser host, including a touch-emulated spectator.

The `test:phase7` browser check uses separate English and French Chrome profiles. It covers restricted versus, the scoreboard, a server-confirmed purchase, diagnostics, host recovery, match closure and a stale page that must stop before connecting. The regular Node tests also exercise two players at 50, 100 and 200 ms RTT with jitter, blocked releases, a 400 ms upstream stall and a 650 ms downstream stall. These delays simulate ordered delivery over a stalled connection.

`npm run test:soak` advances one room at a time for 1,800 simulated seconds each in co-op and limited versus. Use `-- --seconds 18` for a quick check. It drives both seats with generated controls, cycles bot handoffs, rotates reconnect tokens and checks snapshot continuity. The ignored JSON report in `output/` includes per-seat payload rates and p50/p95/p99/max times. Input handling, game ticks and JSON serialization are included in the turn time. Browser rendering, WebSocket framing, TLS and real network delays are excluded. Test real clocks and multiple rooms separately.

The internet suite defaults to a local TLS proxy with a temporary certificate pinned only in the test browser. It exercises both modes, a secure cookie, simultaneous play, a dropped guest socket, bot takeover, rejoin, reload, invitation replay denial, an independent spectator in free flight and revocation of the viewer before ending the match. To test a running temporary host over its real HTTPS origin use `npm run test:internet -- --live http://127.0.0.1:8769/ --mode coop` or select `versus`. The live run uses an isolated Chrome guest, normal certificate checks and the actual internet route. It cancels its test room and skips the second full page load. The three browser contexts run on the host computer.

The spectator suite uses controlled elimination and respawn snapshots inside two test browsers. It checks target cycling, camera position, first-person weapons, the scoreboard and the no-survivor case. A third browser then uses a real spectator invitation, moves the camera in free flight and reconnects. Revocation must leave both players connected and advancing.

The internet suite independently decodes the on-screen spectator QR from a screenshot in memory, checks it against the invitation, then joins with a touch-enabled Chromium phone profile. The profile simulates a phone on the development machine. It does not measure physical camera scanning or mobile GPU performance.

The host uses a pinned copy of the QR encoder in `public/private.js` to keep the private client self-contained. Run `npm run vendor:qr` after updating `uqr`. Verify the generated section with `node tools/vendor-qr.mjs --check`.

The aim test exercises both Spec-Ops seats with and without pointer lock. It checks the centered sights, 52° field of view, crosshair, aimed shots and both suppressor animations against the server’s ammunition and shot events.

The stance test turns two co-op players toward each other. It checks the other player's Vintage mesh height on crouch and release, both midair poses, the ground shadow and the first landing pose in each direction. It saves screenshots under `output/stance-OPS-*`.

The HUD suite checks aiming, firing, movement, the original crosshair, radar modes and the Tab scoreboard for both players in English and French. Versus simulates a blocked pointer lock request for the host and a missing pointer lock API for the guest. Use `--round` to follow the match through a round transition.

The private browser suite plays both modes with separate contexts, reloads the host and guest, tests a delayed socket close and a simulated page restoration and rejects a third browser with the consumed invitation. The TLS suite needs OpenSSL with `req -addext`. It maps a test name to loopback inside Chrome, pins an ephemeral certificate, checks HTTPS and WSS, renews the link and replaces a guest after a shortened reservation. It stubs clipboard writes and masks the invitation in the screenshot.

The default tests bind ephemeral loopback ports. The browser checks require installed Chrome or `CHROME_EXECUTABLE`. They open two independent contexts, issue real key events, verify their assigned cameras and ammunition, compare same-tick poses and observe bot takeover. The optional longer check also exercises smoke and a co-op round transition. The reconnect option interrupts the versus browser connection and checks automatic seat recovery. Screenshots go to ignored `output/`. Socket tests cover isolation, rejection, stale controls, input expiry, both players leaving and successful token rotation on rejoin. Run the offline regression suite in the game checkout separately.

The latency harness delays both directions of two browser WebSockets in FIFO order. Default simulated round trips are 50, 100 and 200 ms with up to 8 ms jitter per leg. Change them with `--rtt 50,100,200 --jitter 8`. The optional stall holds the release command and subsequent packets for an additional interval. Reports in `output/latency.json` and `output/latency-stall.json` measure time from keypress to visible motion and first acknowledged frame, matching server poses, corrections, settled errors and rewind age. The event age at snapshot delivery can include up to three ticks after the historical ray was sampled. Run these checks without competing browser benchmarks for cleaner timings.

## Scope and limits

The Node.js server caps private rooms at four and simultaneous WebSockets at twelve. These are resource limits, not measured capacity. Rooms run in one Node process and disappear on restart. There is no built-in account authentication, matchmaking, TLS termination or public listener. Trusted rooms transmit all ten poses and the bomb state. See [Choosing visibility](#choosing-visibility) for restricted versus. Multi-room load, packet loss and two-device internet playtesting remain open. Keep the development host port private. The simulation supports held aim on the two rifles with switchable optics. Shield purchases remain unavailable. The client uses the game's spectator weapon, first-person crosshair and tactical radar. The multiplayer scoreboard and equipment display read the server snapshots. Audio, feel and balance still need human playtesting.

## Project credits

The server loads the multiplayer simulation from the [Chokepoint](https://github.com/lgcarrier/chokepoint-game) game build. Chokepoint began as an adaptation of [Saltline](https://claude.ai/artifact/BGY1SztrAYcJQHSsnHHGmp), a browser FPS demo by Felix Rieseberg created with Claude Fable 5.2. The [game’s third-party notices](https://github.com/lgcarrier/chokepoint-game/blob/main/THIRD_PARTY_NOTICES.md#saltline) describe the engine, procedural scenery and sound synthesis adapted from the demo.

The lobby uses [uqr](https://github.com/unjs/uqr) to generate invitation codes. Its MIT notice is included in [the browser module](public/private.js) and [the lobby](public/lobby.html).
