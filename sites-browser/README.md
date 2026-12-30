# Chokepoint browser host

The private multiplayer Site uses this mode for games between friends. The host runs the official Bomb Defusal or Hostage Rescue simulation and the server's private room logic inside a dedicated Web Worker. The [31 official combat maps](../README.md) offer 30 Bomb Defusal layouts and 25 Hostage Rescue layouts. Marquee requires Hostage Rescue. The worker checks every room request against the same map and mission list as the simulation. Each match has its own worker. The host can inspect or change its local execution, including any hidden game state. Use the separate Node service for a match that must survive a host tab closing, device sleep or browser throttling.

## Co-op and versus presets

1. In the multiplayer launcher choose co-op or versus, enter an optional nickname and select OPS (defend) or MRC (attack). The host can enable **Sites relay only** in Connection options to prevent direct connections for both the guest and spectator. This can add substantial latency. Limited visibility in versus disables spectator invitations.
2. Share the player link with one friend who already has Site access. The guest can edit their nickname and change sides. Co-op keeps both players together. Versus swaps their sides. A side change clears both confirmations.
3. Click one of the four operators below your team, then select Ready. A three-second countdown begins. Withdrawing a vote or losing a player cancels the countdown. A spectator sees the roster without a vote. In the match, Tab shows the players and I opens host controls. Press **B** for the [buy menu](../README.md#buy-menu), **O** for equipment and **F6** for diagnostics.
4. After a completed match the same two players can select Play again within ten minutes. The room retains its spectator, seats, roles and names. Scores, input, prediction and the simulation reset on restart. Ending the room manually closes it for everyone.

In preset and custom rooms, each player can choose an operator until the countdown. The selected Spec-Ops operator holds a Kestrel M4 and the selected Merc holds a KZ-47 for the preview. Starting weapons stay the same. The room remembers each player's choice for each side through team changes, reconnects and rematches. Spectators see the selected uniforms during play.

Only the Sites adapter opts into the lobby. Its create packet sets `lobby:true` and can include `team` and `name`. For the two presets the Worker assigns both seats and accepts only a player's own changes via `{type:'lobby',name?,team?,ready?}` or a separate `{type:'lobby',operator}` with a team roster ID. The client renders confirmed lobby messages. Never start a game or assign a team using a client timer. Both the browser Worker and the Node server still accept the original two-seat flow without the flag.

## Phase 11 custom teams

Select **Custom teams**, pick 1–5 starting operators per side and choose the host team. With bot fill off, a full 5v5 needs a host and nine guests, all ready. With bot fill on, a host can start alone. Everyone present must confirm readiness. Any unoccupied seats within the chosen sizes are scripted bots. Joining during play takes over the current actor, including health and inventory. A fallen actor returns next round. An occupied seat stays reserved for 90 seconds after disconnect in either mode.

Choose an open seat and send its single-use link to the intended player. Use **I** during play. Generating a new link replaces only that seat's invitation. A separate spectator link is available unless limited visibility is selected. Invitations do not grant Site access. Use different tabs for different seats and come back in the original tab to resume.

The Sites bridge sends `{type:'create',mode:'versus',lobby:true,team:'OPS',format:{ops:2,mrc:5,bots:false}}`. Slot 0 is the host. Each subsequent slot is a guest channel. Use the current lobby assignment to map a channel to an actor. The guest channel opens with `{type:'open',id,role:'guest',slot}`. The number on join and resume must match the mailbox. Only the host receives the array of one-use invitations. The fragment carries the secret and the query string carries only the public slot. A spectator has a separate channel and sends no slot.

Each player has one independent connection to the host. The existing D1 room/role key distinguishes `guest1` through `guest9`, the preset `guest` and the separate `spectator`. Direct peers negotiate compression for custom guest snapshots. Control traffic and admission credentials stay outside those compressed batches. A guest may fall back to Sites while the others stay Direct. A failed replacement offer can be retried from the selector. It cannot block the host's simulation updates. An overloaded host queue disconnects only that session and keeps its mailbox available for reconnect. The host HUD shows connection counts, with the highest active guest round trip as the timing reading. Per-player route details are in the lobby.

Discovery is opt-in on each device. No TURN server is configured. Some network pairs will need the Sites relay. The host's upload, CPU and ability to keep the tab running still matter. Measure the actual guests' F6 readings on the target networks before making a playability claim.

## Phase 12 private match operations

The custom lobby groups seats by starting team. The host can step through uncopied links with **Next seat**. The copy indicator is local and does not confirm delivery. All players see guest routes, approximate round trips and an advisory connection check. The host shares only slot, route, bounded timing and a quality label. A missing measurement stays pending.

During setup send `{type:'lobby', revision, move:sourceSlot, to:destinationSlot}` using the displayed roster revision. Guests can move themselves into an available seat. Only the host can move others or swap connected players. The room checks the revision and rejects stale requests. A move changes actor assignments, resets all votes and cancels the countdown. Channel numbers, roles, names and reconnect credentials follow the players. The room replaces any affected open-seat invitation. A host can explicitly release a disconnected guest's reservation with `{type:'lobby', revision, release:slot}`. This invalidates the old return ticket.

Direct peers negotiate binary WebRTC frames to avoid base64 expansion. Older peers can use text frames. The Sites mailbox still uses JSON. Each channel tracks delivery progress even if heartbeat traffic continues. A stalled peer falls back to Sites and retries Direct independently with staggered backoff. Under pressure, newer position samples can replace obsolete ones while transitions and gameplay cues are retained. Active relay requests do not have to drain before Direct can resume.

For HTTP/1 or a measured browser queue delay above 45 ms, the host limits simultaneous exchanges per active relay connection. With two or three relay peers the limit is two, with four or more it is one. A request stuck for 350 ms permits another attempt up to the usual ceiling of four. Direct links and absent players do not consume that budget. After two seconds without evidence of contention, multiplexed connections can use all four requests again.

**F6** shows recent application upload in Mbit/s on the host. This counts Direct payloads and Sites request bodies, including spectator traffic, over a two-second window. It excludes transport headers and retransmissions. Three consecutive samples below 55 Hz, over the 16.7 ms tick budget or over 400 ms behind can trigger a host warning. Use **I → Match health** to inspect guest connections and **Save report** before a rematch. The local JSON includes sampled route counts, returns, upload and 95th-percentile guest round trips capped at 1,000 ms. The slot histories can span replacement players. No names, addresses, keys, invitations or room IDs are included. Guest F6 input acknowledgements are a separate end-to-end measurement.

## Phase 15 private 5v5 field checks

Direct capability 128 enables a three-message exchange in each direction on the ordered gameplay data channel. A healthy pulse alone cannot promote the connection. During validation both peers continue playing over Sites. A timeout after 2.4 seconds counts as a failed validation and triggers the existing per-link retry logic. A transient disconnected ICE state no longer tears down a working link. Silence, missing acknowledgements and terminal failures still do. During the first 800 ms of negotiation in the lobby, an admitted peer can poll at 100 ms. The candidate budget leaves room for four late mapped addresses after 16 ordinary candidates. Per-device discovery remains opt-in. Relay-only rooms never use WebRTC.

For active numbered guests on Sites, a single deadline timer supplements the browser sweep. With recent HTTP timings the minimum interval is 30 ms for precision input, 37 ms for movement and 50 ms while holding position. The controller accounts for smoothed HTTP duration plus jitter headroom and caps the interval at 72 ms. Transitions wake the queue earlier. The four-request ceiling, backoff and host batching still apply. No extra timer runs for a spectator, an absent guest, the host or a legacy guest.

**Custom teams → Compare hosts** now needs the host and a volunteer. Alongside the Phase 14 upload test, the host samples its own paths once per second using existing diagnostics. At least four observations are needed for healthy Direct and six for sustained relay use. At least 80% of the last twelve available observations must agree. Stale links, departed guests, forced relay links and spectators cannot earn Direct credit. If all guests have stable Direct, keep the current host when it meets the upload budget. A Direct majority gives it 50 ms of tolerance. When most guests need Sites, favor a volunteer with a proven path to this host within 15 ms of the best qualified score. The recommendation cannot measure paths between guests. Switching still requires fresh invitations.

Sharing with the host starts off. Enable it in the guest lobby or toggle **F8** with **F6** visible during play. The host Worker advertises support on admission. It binds reports to an admitted guest slot and the current match. Roughly every two seconds, the guest can send a bounded input p95 and counts of stalls, late acknowledgements, overflows and route changes on the existing encrypted connection. The host sees current readings and age under **I → Match health**, separately from the host's own RTT and jitter. A missing reading is unknown. The host can save a local report including fresh values, failed Direct validations and the last observed successful setup and validation times in milliseconds. Setup includes validation. These fields exclude addresses and ICE details. A withdrawal clears the live value, and a missing report expires after 6.5 seconds. Reconnect and rematch reset consent. No other guest or spectator receives these numbers. Previously saved local copies are unaffected.

### Phase 15 measurements

Matched Chrome runs used ten automated player seats and a read-only viewer on one Mac with real browser Workers, a loopback Sites preview and seeded delay with ±10 ms jitter on each leg. The comparison uses the highest sampled rolling ten-second guest input acknowledgement p95 after disruption. It is illustrative, with one run per profile per build. Request counts cover the same sampling window for both builds. No remote NAT or ten-device rendering test is implied.

| Setup and sample duration | Phase 14 relay p95 | Phase 15 relay p95 | Phase 14 requests | Phase 15 requests |
| --- | ---: | ---: | ---: | ---: |
| Holding position, relay only, 65 ms per leg, 24.5 s | 499 ms | 419 ms | 3,767 | 5,223 |
| Movement, relay only, 65 ms per leg, 30.5 s | 420 ms | 402 ms | 7,120 | 7,998 |
| Movement, relay only, 40 ms per leg, 34.5 s | 302 ms | 301 ms | 10,050 | 9,862 |
| Mixed inputs, four Direct and five relay guests, 40 ms per leg, 3% HTTP failures, 35.5 s | 395 ms | 366 ms | 4,942 | 5,617 |

All profiles averaged 60 Hz. The holding-position run used 39% more HTTP requests. The 40 ms movement difference is too small to claim a gain. The mixed run had a Direct peak of 152 ms in both builds. During the Phase 15 sample, 170 injected failures accompanied 18,804 acknowledged commands, zero one-second stalls, zero expired commands, zero overflows and no unexpected route changes. Before sampling, a forced close and one-way stall returned to Direct in 1.01 s and 1.76 s respectively. The relay carried new commands during recovery. A separate setup fault test blocks the return direction on one gameplay stream while nine guests play. It requires failed validation, continuing movement and fire, and automatic promotion on repair.

Run against a local multiplayer preview with `CHOKEPOINT_PREVIEW_PORT` set. `CHOKEPOINT_PATTERN` accepts `still`, `aim`, `move` or `mixed`. Without an override all guests move.

```sh
node sites-browser/phase15-direct.mjs
node sites-browser/phase12-lobby.mjs
node sites-browser/phase12-ui.mjs
CHOKEPOINT_RELAY_ONLY=1 CHOKEPOINT_ONE_WAY_MS=65 CHOKEPOINT_PATTERN=still CHOKEPOINT_SOAK_SECONDS=14 node sites-browser/phase12.mjs
CHOKEPOINT_HYBRID=1 CHOKEPOINT_PATTERN=mixed CHOKEPOINT_FAILURE_PERCENT=3 CHOKEPOINT_SOAK_SECONDS=25 node sites-browser/phase12.mjs
CHOKEPOINT_PATTERN=mixed CHOKEPOINT_SOAK_SECONDS=180 node sites-browser/phase12.mjs
```

With eight Direct guests, one relayed guest and a viewer, a 190.5-second mixed-input sample ran alongside other Chrome suites. It averaged 60 Hz with 100,847 commands acknowledged, zero stalls, expired commands or overflows and no unplanned route changes. The highest ten-second p95 sampled on Direct was 153 ms and on Sites was 638 ms. Repeating with the other test suites closed for 100.5 seconds yielded 60 Hz, 53,205 acknowledged commands, zero stalls, expired inputs, overflows or route changes and sampled peaks of 145 ms and 345 ms respectively. This shorter run did not reproduce the spike. The difference does not establish its cause.

On multiplayer Site version 14, three tabs on the same Mac joined a 5v5 room with seven bots and Sites relay only. All three volunteers compared hosts. The two guests measured 431 ms and 461 ms input p95 since joining at the movement check, with no one-second stalls or late inputs. The moving guest's ten-second p95 was 455 ms with a queue p95 of 47 ms and HTTP p95 of 167 ms including 76 ms of Sites handling. The host ran at 60 Hz and displayed only the opted-in guest's readings, both after the second guest enabled sharing, and one again after withdrawal. The test room was closed. These are point observations of the private service.

A live trial still needs ten people on several independent networks. Check sustained guest p95 against 150 ms on Direct and 350 ms on Sites, collect optional reports, and repeat with a different host. The slower relay profiles exceed that target. Allow for HTTP request volume and browser scheduling when evaluating the tradeoff.

## Phase 14 host comparison and relay pacing

**Custom teams → Compare hosts** is optional. Before pressing Ready, two or more players can run **Test my connection**. Each device makes one warmup, three timed empty requests and a 128 KiB random upload to the same private origin. The host sees the median round trip to Sites, its range and an upload estimate that includes the round trip. The game Worker uses the admitted channel slot, keeps only three bounded numbers and removes them on departure, countdown or expiry after two minutes. Guests never receive the other results. These self-reported measurements affect neither admission nor gameplay.

Allow 400 kbit/s per configured seat, counting the host seat as headroom for bursts or a viewer. At 5v5 this is 4 Mbit/s. Among volunteers who clear that threshold, prefer a low median plus twice the variation plus the estimated transmission time for a 50 ms update at the target rate. Keep the current host if within 15 ms. The comparison cannot test guest-to-guest Direct paths, browser throttling or the CPU under load. Changing hosts requires a new room and links. Nothing migrates when the host closes the tab.

**Internet Direct → Retry Direct** works on eligible relayed links without changing the local STUN choice. Failed attempts are rate limited. The host staggers retries. Healthy connections stay open. For a proven numbered gameplay channel, sustained receive silence triggers fallback in 625–1,100 ms according to recent RTT and jitter. A separate acknowledgement watchdog covers a one-way stall. The selected ICE pair, when available, contributes only a local category (host or mapped). This does not establish whether two devices are on the same LAN.

Negotiated capability 64 packs each gameplay snapshot into self-contained rows with presence masks and extension fields. This preserves omitted values, redaction, precision, animation data, cues and existing packet sequence handling across route changes. The guest bounds expansion before accepting the result. Legacy peers keep object snapshots. Controls and credentials stay out of the gameplay compressor. No simulator tick, render settings, assets, seat format or database schema changed.

Numbered relay guests prioritize input transitions. During active play the normal interval is 28–48 ms for fine aim and actions and 35–48 ms for sustained movement, adjusted by HTTP duration and pipeline occupancy. Idle polling stays at 72 ms. Grouped hosts budget requests across seats before sealing poses. The host limits concurrent grouped gameplay requests to avoid creating one HTTP queue per guest under load. Controls bypass this shared budget. Guest **F6** and **Shift + F6** show a rolling ten-second relay breakdown. Queue time starts with the first waiting input per dispatch. HTTP includes the response body and any Sites exchange time reported by the Worker. The three p95s are separate distributions and should not be added together. The route input p95 and stall counts remain the end-to-end measures.

### Phase 14 measurements

Local Chrome on the same Mac, ten automated players and a read-only viewer, private Site preview with in-memory SQLite and seeded ±10 ms per-leg jitter. These are short samples from individual runs. For each relay profile the value below is the highest sampled 10-second input ACK p95 across guests after the intentional disconnect and return. Direct bytes cover the nine player links only. The relay upload reading includes the spectator. All bandwidth is application traffic, excluding HTTP and underlying network headers.

| Scenario | Phase 13 | Phase 14 |
| --- | ---: | ---: |
| Direct nine-guest host payload, 40 ms per leg | 250,429 B/s | 155,388 B/s |
| Direct recovery after close, including fallback | 1,499 ms | 1,012 ms |
| Direct recovery after one-way stall | 2,782 ms | 1,764 ms |
| All relay, 40 ms per leg, 50.5 s sample | 317 ms | 303 ms |
| Peak sampled host upload in that relay run | 386,001 B/s | 244,961 B/s |
| HTTP requests in that relay run | 11,968 | 14,718 |
| All relay, 75 ms per leg, 26.5 s sample | 910 ms | 474 ms |
| HTTP requests in the slower run | 6,442 | 5,947 |

The faster case used about 23% more HTTP requests. The slower run kept all 5,310 host exchanges in 531 groups, with no single exchanges. Both averaged 60 Hz. In a separate 40 ms hybrid run with 3% injected HTTP failures, 151 requests failed as intended. Four Direct and five relay guests plus a spectator continued advancing. Peak sampled input p95 was 144 ms on Direct and 381 ms on Sites during the settled period. The rolling measurements rise during a forced interruption. A relay-only connection can still feel slow, even at 60 Hz.

Reproduce from the server checkout on an isolated local preview. Set `CHOKEPOINT_PREVIEW_PORT` for the listener. Use `CHOKEPOINT_BASELINE=1` with the old Site to skip checks for new timing fields.

```sh
node sites-browser/phase12.mjs
CHOKEPOINT_RELAY_ONLY=1 CHOKEPOINT_SOAK_SECONDS=40 node sites-browser/phase12.mjs
CHOKEPOINT_RELAY_ONLY=1 CHOKEPOINT_ONE_WAY_MS=75 CHOKEPOINT_SOAK_SECONDS=16 node sites-browser/phase12.mjs
CHOKEPOINT_HYBRID=1 CHOKEPOINT_FAILURE_PERCENT=3 CHOKEPOINT_SOAK_SECONDS=20 node sites-browser/phase12.mjs
```

On the private multiplayer Site, version 13, three tabs on the same Mac completed the comparison and started a 5v5 room with seven bots and Sites relay only. The measured host ran at 60 Hz. Guest input acknowledgement p95 since joining was 469 ms and 483 ms with zero stalls or late inputs at the end of the short check. In one ten-second window of sustained input the moving guest reported 405 ms p95, including a 49 ms queue p95 and 144 ms HTTP p95. Sites processing accounted for 65 ms p95 within HTTP. These figures are a snapshot of the live service and do not establish a repeatable internet improvement.

A field trial with ten people on several independent home networks is still needed. Compare end-to-end guest ACKs, stalls, late inputs and host frame times through a complete match and rematch. Keep the browser hosting the simulation visible.

## Phase 13 internet connections

Start with **Connection options → Internet Direct** when hosting on different home networks. Each player also has an **Internet Direct** control in the lobby. A player who opts in lets [Cloudflare STUN](https://developers.cloudflare.com/realtime/turn/) see this device's public IP and port during discovery. Only that device uses the fixed discovery endpoint. A guest cannot enable it for the host or another player. A new page defaults to off, apart from the host's own one-launch selection. Disabling it affects future attempts. A healthy Direct session stays connected. **Sites relay only** overrides discovery for the whole room.

WebRTC peers negotiate trickle ICE and send candidates through their existing protected channel as they arrive. Older clients get a single description with gathered candidates. Each new negotiation gets a new generation so delayed candidates cannot affect a replacement. Returning online can advance a backed-off retry. Only the host starts a connection. Some networks still require the Sites relay, including those blocking peer UDP.

In a custom match with multiple relay peers, the host's network Worker collects sealed exchanges from one simulation update for up to 6 ms. It flushes early when all active listeners are present. Duplicate roles, oversized requests or expired deadlines split the group. A single eligible recipient uses the existing exchange. Each slot retains its own key, invitation, payload, deadlines and acknowledgements. A previous Worker rejecting the operation with 400 switches this host to single exchanges. Three consecutive batch failures suspend grouping for ten seconds. The per-channel retry backoff remains active. The older in-page host fallback with individual network workers keeps using single exchanges. See the [mailbox protocol](../sites-relay/README.md).

Guest **F6** now includes route-specific input acknowledgement percentiles. With F6 open, **Shift + F6** saves `frimas-input.json` locally. A guest can also download the report at rematch. Routes are attributed when an input is sent. A stall is a second with outstanding commands and no acknowledgement progress. Inputs still outstanding after three seconds are counted separately from the percentiles. A bounded queue also reports overflows. Reports reset on a fresh connection or rematch and contain no room, name, IP, credentials or event log. The host's report continues to measure link round trips.

### Phase 13 measurements

On the same Mac, the Phase 12 and 13 all-relay Chrome runs used ten automated players, a read-only viewer and the local SQLite preview with 40 ± 10 ms delay per leg, seed 12 and `CHOKEPOINT_SOAK_SECONDS=40`. The highest sampled input p95 among guests after recovery fell from 559 to 314 ms. Peak sampled host application upload rose from 1.29 to 3.10 Mbit/s as the host delivered more snapshots. A separate 120-second isolated run reached 316 ms at 60 Hz, with 26,100 recipient exchanges grouped into 2,610 host requests. A shorter run under concurrent test load reached 659 ms. These measurements exclude initial failover spikes.

With the same local delay, Direct recovered in 1.50 s after closure and 2.71 s after a one-way stall. After settling, the slowest Direct guest measured 145 ms and the single relay guest measured 310 ms. In a separate mixed run with four Direct guests, five relay guests and 203 simulated HTTP errors, the highest sampled p95 reached 145 ms on Direct and 444 ms on relay. With 80 ± 20 ms per leg and concurrent tests, a relay sample reached 1,210 ms.

Two isolated Chrome clients each gathered a public candidate with opt-in Cloudflare discovery. A brief live check on private Sites version 12 with three tabs on one Mac, seven bots and forced relay showed about 60 Hz. The two guests recorded input p95 since joining of 483 and 509 ms with no reported one-second stalls or relay errors at the reading. The 350 ms relay goal remains open. Testing ten people on independent networks is still required to assess traversal success and internet responsiveness.

## Phase 10 network behaviour

The host has a network Worker and a separate simulation Worker. The network Worker can handle the Sites relay and exchange gameplay with the simulation while the host draws a frame. It reports aggregate counters back to the host. A fresh MessagePort carries each direct connection attempt to the window, where WebRTC is available. On browsers without nested workers the host can start the original in-page bridge before admission. A guest or spectator offloads the relay HTTP and packet codec when module workers are available. All paths use the same room protocol.

The host can opt into a screen wake lock in the waiting room or **I** menu. The lock is released when hidden or leaving and requested again when visible if still enabled. The host must watch for denial or revocation. Sleep, suspension or tab closure can still end a match.

During play, each new host snapshot can trigger an exchange. A guest sends presses, releases, inventory actions and probe replies ahead of routine polls. Sustained failures back off to 900 ms and an online or visibility event wakes the link. Each channel has at most four concurrent polls. Successful requests clear the backoff. Waiting players use slower polls and empty invitations use read-only checks between heartbeats.

The simulation applies at most one command per seat per tick. It skips superseded aim samples while retaining press and release transitions. A held input expires after 250 ms or 15 repeated steps. Fresh latency probes go out every 500 ms. Shots use a valid rendered tick and the host's measured latency, capped at 15 ticks of rewind. The guest accounts for matching movement already held by the host and predicts at most 32 to 48 commands depending on latency. Remote actors interpolate from the last displayed frame, including the eye and feet during a midair crouch.

## Build and test

Build the matching game with `npm run build` in the official game checkout, then install the server's development dependencies with `npm ci` in this checkout. Run these commands from the server root.

```sh
node sites-browser/build.mjs
node sites-browser/test.mjs
```

The first command writes the single classic worker script to `sites-browser/output/frimas-worker.js`. The ignored output can be regenerated. A packager may also import `buildBrowserHost()` from `sites-browser/build.mjs` and use the returned `{code,gameBuild,protocol}`. Bundle the browser client from the same build. Serve the worker as JavaScript on the host page's secure origin. It uses Web Crypto, needs no app secrets and opens no sockets itself.

The second command starts an ephemeral loopback server and runs an isolated Chrome worker. It checks both modes, role checks, stale builds, invitation reuse, spectators, host and guest recovery, bot handoff, firing, purchases and limited visibility. It needs Chrome or `CHROME_EXECUTABLE`.

## Transport contract

* Create the worker with `new Worker('/local/frimas-worker.js')` and wait for `{type:'ready'}`.
* A trusted local bridge assigns a unique string channel ID of 1–256 characters and a role of `host`, `guest` or `spectator`. Send `{type:'open',id,role}`. Only the local owner gets `host`. Never let incoming peer messages set or reuse IDs, roles or envelopes.
* Send `{type:'message',id,packet}` using a parsed object. The first packet within five seconds must include `protocol` and `build`. The host sends `create`, the other player sends `join`, a viewer sends `watch`, or any role may use its own valid `resume` credential. These are the private local messages in the server README.
* Forward outgoing `{type:'message',id,packet}` only to that channel. Keep invitation and reconnect credentials out of logs, diagnostics, persistent relay storage and URL paths. The bridge owns connection liveness, ordered delivery, input size limits and outbound backpressure.
* On transport loss, send `{type:'close',id}` immediately. On worker-initiated `{type:'close',id}`, close that channel. Keep the same worker alive for the other participants and reconnect with a new ID. A bot covers a lost player during the 90-second Sites reservation. On final teardown terminate the worker.

## Hosting and recovery

The multiplayer Site is separate from the solo release. A visitor needs access to the multiplayer Site before using a player or spectator link. Open the link in the signed-in browser. Each invitation lasts five minutes and can be claimed once. A player who loses the connection should return to the same tab and profile. A bot covers the seat for up to 90 seconds before the host may invite a replacement. Closing or reloading the host tab ends that session. A new tab cannot inherit the host's worker.

The Sites Worker and D1 hold an expiring mailbox for each role. The local host bridge assigns opaque worker IDs and sends authorized messages to the simulation. The client attempts a browser-to-browser WebRTC data channel after admission. It starts without external address discovery. Sites carries the signaling and relays gameplay when peers cannot connect. Direct peers can learn network addresses. Use only with trusted friends. AES-GCM protects packet batches using the invitation secret, which Sites also receives during admission. Treat the Site as trusted. Never log request bodies or share traces with room credentials.

Press F6 in a match to see the guest connection (Host before admission, Direct or Sites after admission), acknowledgement round trip, jitter, cumulative relay payload in KiB, simulation speed, snapshot age and prediction error. The meter measures application acknowledgements, including polling and queueing. Input ACK separately tracks sampled command to covering snapshot on the same local clock, with p50 and p95 for the last ten seconds. Host input is local. An observer has no player input. Direct peers use a separate unreliable channel to test one echo per second with a two-second deadline. Sites reports failed HTTP exchanges. The 30-second counters never treat coalesced snapshots as packet loss.

The bridge falls back to Sites when a direct channel closes or stalls. It retries direct negotiation with bounded backoff unless the host disabled it. It retains button edges and inventory changes ahead of redundant poses, and keeps event and equipment cues when replacing an old snapshot. Distinct commands can still overflow the six-command simulation queue. Peers negotiate support for compressing gameplay batches before encryption. Control packets, invitations and credentials stay outside compression. The idle lease is 60 seconds. A host exchange after a claim renews it for 110 seconds to cover the 90-second seat reservation plus a heartbeat and jitter. The peer cannot extend the lease. Replacing the invitation resets it to 60 seconds. A healthy direct link can continue after a lease expires, but a later reconnect may need a new invitation.

Direct is most useful on a shared network. Separate home networks often need the relay, which can add substantial latency. Polling uses D1 reads and writes while a room is active. Even a direct connection checks the mailbox periodically for recovery. There is no host migration, ranked integrity guarantee or background uptime guarantee.

The waiting room, rematch screen and host invitation dialog for an open seat draw the background at up to 10 Hz. Active controls and the simulation run at their normal rates. A guest or spectator reloading a reserved seat skips the optional offscreen warmup on the return path to save time. If a graphics fence times out during the optional offscreen warmup, the client retries that load once with the optional pass skipped. It preserves the original invitation for admission, resolution, effects and quality settings. A first use of a resource might take longer on the recovered path.

## Reproduce the Sites tests

With the multiplayer Site preview at http://127.0.0.1:19780/ and a current Node with built-in SQLite, run these from the server repository.

```sh
npm test
node --test sites-browser/*.test.mjs sites-relay/*.test.mjs
node sites-browser/test.mjs
CHOKEPOINT_DIRECT=1 node sites-browser/integration.mjs --mode coop
CHOKEPOINT_RELAY_ONLY=1 node sites-browser/integration.mjs --mode versus
node sites-browser/spectator.mjs
node sites-browser/warmup.mjs
node sites-browser/phase11.mjs
CHOKEPOINT_ONE_WAY_MS=40 node sites-browser/phase11.mjs
node sites-browser/phase11-ui.mjs
node sites-browser/phase12-lobby.mjs
node sites-browser/phase12-ui.mjs
node sites-browser/phase12.mjs
CHOKEPOINT_RELAY_ONLY=1 node sites-browser/phase12.mjs
CHOKEPOINT_SOAK_SECONDS=1800 node sites-browser/phase12.mjs
node sites-browser/phase13-discovery.mjs
CHOKEPOINT_HYBRID=1 CHOKEPOINT_FAILURE_PERCENT=3 CHOKEPOINT_SOAK_SECONDS=40 node sites-browser/phase12.mjs
```

The discovery test checks two rendered clients, independent consent, an unreachable initial route and recovery. By default it intercepts the ICE configuration and uses only local candidates. To contact Cloudflare STUN from the test devices, explicitly set `CHOKEPOINT_TEST_STUN=1`. The hybrid profile begins with five Direct and four Sites guests. A player returns via Sites after bot substitution. Simulated HTTP failures start after recovery. Host counters describe batched and individual gameplay exchanges. The proxy counts the entire room, including peer requests and heartbeats.

The Phase 12 lobby test renders the host with nine automated guests. The UI test renders two clients and covers English and French, narrow screens, stale invitations, moves, reload, release, replacement and report privacy. The network test defaults to 40 ± 10 ms per leg with seed 12. It interrupts one Direct channel, stalls another in one direction and verifies fresh inputs through Sites before Direct returns. It then reconnects a third guest through Sites only. The optional 30-minute run samples eight Direct guests, one relay guest and a spectator, requiring continued ticks, acknowledgements, assignments and routes. It does not run eleven renderers.

In comparable local seeded runs, host payload to nine Direct guests fell from about 349 kB/s to 256 kB/s. That comparison excludes the spectator. Treat it as a local measurement. For an internet test, check actual route selection across networks and collect the guest F6 acknowledgement readings alongside the host's report.

With the same seeded 40 ± 10 ms per leg on the local HTTP/1.1 preview, the slowest Direct guest's input p95 was 143 ms after recovery, and the single Sites guest measured 307 ms. With WebRTC unavailable for the whole room, the slowest guest's p95 fell from 1,143 ms to 566 ms after limiting queued exchanges. Those are short, settled samples after rejoining. In a longer, two-minute all-relay run with other tests sharing the machine, the worst sampled input p95 reached 879 ms while the simulation averaged 60 Hz. Forced disruptions produced higher transient delays. A fully relayed room can remain connected and still feel sluggish. The live service and real broadband links may behave differently.

The 30-minute Phase 12 endurance trial used the same 40 ± 10 ms profile, eight Direct guests, one guest on Sites and a spectator. The simulation averaged 60 Hz. Across 165 samples, the highest observed step p99 was 1.8 ms and the highest sampled guest input p95 was 153 ms on Direct and 368 ms on Sites. This trial preceded the multi-relay queue limit and final lobby refinements. The final build passed the shorter mixed and all-relay trials above. A live two-tab match on one device verified admission, a seat change, Direct and the host's health panel. A ten-person internet match across different networks is still needed.

The scale test runs ten isolated Chromium players and a spectator with the actual Workers and transports, without rendering ten maps. It verifies movement and fire, nine Direct guests, a disconnect, bot takeover, a mixed Direct/Sites return and shutdown. Set `CHOKEPOINT_ONE_WAY_MS` to inject a fixed send delay on both ends of each WebRTC link and on each leg of the Sites preview mailbox. This does not simulate congestion or bandwidth limits. The UI test renders full Frimas clients, checks a nine-link lobby, 1v1 play and reload, 1v5 drop-in, and a narrow French setup screen. Its screenshots mask invitation fields and QR codes. These are loopback checks. They cannot measure Internet NAT traversal or ten players' frame rates.

The first browser integration case requires direct WebRTC on loopback and interrupts it to verify automatic fallback and direct restoration. The second selects Sites relay only, checks that neither browser creates a peer connection, and takes the guest offline for 15 seconds to check bot takeover and recovery. Set CHOKEPOINT_WIRE_DELAY_MS to change the default 35 ms delay added on each leg of a mailbox request. Both use isolated profiles, test shooting and movement with eight bots and check a guest reload and host cancellation. The spectator test emulates a mobile viewer. The warmup test forces a guest graphics fence failure and checks admission with the original invitation. Avoid recording or tracing admission screens.

## Relay benchmark

Use one local preview at a time for latency comparisons. Set `CHOKEPOINT_PREVIEW_PORT` for an alternate loopback port. A loopback HTTP proxy injects one-way delay and jitter before and after the SQLite preview, independently of the browser timers. With the defaults, a guest command and its returning acknowledgement cross four legs at 35 ± 10 ms each, plus scheduling, rendering and simulation. The independent ACK sampler has about 8 ms resolution when the renderer is responsive. It can miss commands during long frames. F6 uses the actual send and acknowledgement events.

```sh
node sites-browser/phase10.mjs --seconds 20 --faults 0
node sites-browser/phase10.mjs --faults 15 --loss 0.03 --stall 2 --hidden 5 --outage 15
node sites-browser/phase10.mjs --seconds 1800 --faults 0
```

The second run injects HTTP 503 responses, blocks the host page briefly, simulates a hidden tab and disconnects the guest. It checks for guest updates before the renderer unblocks, bot control during the interruption and return to the original seat. A visibility event cannot reproduce operating system suspension. The last run accepts rematches and checks for unexpected disconnects. For an internet trial use separate networks, a signed-in physical phone for the spectator and the private multiplayer Site. Record only aggregates from F6.

### Phase 10 local comparison

Three paired 20-second runs alternated the Phase 9 preview (server `1230b51`) and Phase 10 on one Mac. Both used high-quality Frimas at 1280 × 720, two independent Chrome profiles, eight scripted bots and the same seeded 35 ± 10 ms delay on each HTTP leg. A second match was running throughout to exercise renderer contention. These are medians of the three per-run statistics, except the hard correction totals.

| Measure | Phase 9 | Phase 10 |
| --- | ---: | ---: |
| Guest round trip, median | 367 ms | 274 ms |
| Guest round trip, p95 | 475 ms | 323 ms |
| Input acknowledgement, median | 351 ms | 287 ms |
| Input acknowledgement, p95 | 757 ms | 520 ms |
| Prediction correction, p95 | 54 cm | 31.8 cm |
| Hard corrections across three runs | 20 | 1 |
| Host simulation, median | 60 Hz | 60 Hz |
| Combined relay requests per second | 33.3 | 32.9 |
| Combined HTTP body bytes per second | 95,571 | 105,539 |

The per-run median round trips were 330 / 367 / 373 ms and 264 / 274 / 280 ms respectively. The observed improvement varies by trial. Moving relay work off the renderer lets more complete updates through even during slow frames, at the cost of higher payload volume. HTTP headers and asset downloads are excluded. Local SQLite, simulated delay and same-machine clients cannot establish results on separate internet connections.

The network endurance run lasted 1,800.2 seconds, covered a rematch and recorded zero reconnects or path changes. Median host speed was 60 Hz. This run used the shipped network transport before the final long-frame prediction correction and repeat-count change. The final build passed the three comparisons above and a separate interruption run. It recorded all 13 injected HTTP 503 errors, 84 guest ticks before the end of the two-second renderer stall and 297 ticks during five seconds of simulated host tab hiding. A bot took over during 15 seconds offline. The original guest regained the seat 518 ms after going online.
