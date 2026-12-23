# Frimas browser host

The private multiplayer Site uses this mode for games between friends. The host runs the official Frimas simulation and the server's private room logic inside a dedicated Web Worker. Each match has its own worker. The host can inspect or change its local execution, including any hidden game state. Use the separate Node service for a match that must survive a host tab closing, device sleep or browser throttling.

## Phase 9 private rooms

1. In the multiplayer launcher choose co-op or versus, enter an optional nickname and select OPS (defend) or MRC (attack). The host can enable **Sites relay only** in Connection options to prevent direct connections for both the guest and spectator. This can add substantial latency. Limited visibility in versus disables spectator invitations.
2. Share the player link with one friend who already has Site access. The guest can edit their nickname and change sides. Co-op keeps both players together. Versus swaps their sides. A side change clears both confirmations.
3. Both players select Ready. A three-second countdown begins. Withdrawing a vote or losing a player cancels the countdown. A spectator sees the roster without a vote. In the match, Tab shows the players and I opens host controls. Press F2 for diagnostics.
4. After a completed match the same two players can select Play again within ten minutes. The room retains its spectator, seats, roles and names. Scores, input, prediction and the simulation reset on restart. Ending the room manually closes it for everyone.

Only the Sites adapter opts into the lobby. Its create packet sets `lobby:true` and can include `team` and `name`. The Worker assigns both seats and accepts only a player's own changes via `{type:'lobby',name?,team?,ready?}`. The client renders confirmed lobby messages. Never start a game or assign a team using a client timer. Both the browser Worker and the Node server still accept the original two-seat flow without the flag.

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

The Sites Worker and D1 hold an expiring mailbox for each role. The local host bridge assigns opaque worker IDs and sends authorized messages to the simulation. The client attempts a browser-to-browser WebRTC data channel after admission. It has no external ICE servers. Sites carries the signaling and relays gameplay when peers cannot connect. Direct peers can learn network addresses. Use only with trusted friends. AES-GCM protects packet batches using the invitation secret, which Sites also receives during admission. Treat the Site as trusted. Never log request bodies or share traces with room credentials.

Press F2 in a match to see the guest connection (Host before admission, Direct or Sites after admission), acknowledgement round trip, jitter, cumulative relay payload in KiB, simulation speed, snapshot age and prediction error. The meter measures application acknowledgements, including polling and queueing. It does not infer packet loss from skipped snapshots.

The bridge falls back to Sites when a direct channel closes or stalls. It retries direct negotiation with bounded backoff unless the host disabled it. It retains button edges and inventory changes ahead of redundant poses, and keeps event and equipment cues when replacing an old snapshot. Distinct commands can still overflow the six-command simulation queue. Peers negotiate support for compressing gameplay batches before encryption. Control packets, invitations and credentials stay outside compression. Idle invitation checks read the mailbox and periodically renew its 60-second lease. A healthy direct link can continue after that lease expires, but a later reconnect may need a new invitation.

Direct is most useful on a shared network. Separate home networks often need the relay, which can add substantial latency. Polling uses D1 reads and writes while a room is active. Even a direct connection checks the mailbox periodically for recovery. There is no host migration, ranked integrity guarantee or background uptime guarantee.

The waiting room, rematch screen and host invitation dialog for an open seat draw the background at up to 10 Hz. Active controls and the simulation run at their normal rates. A guest or spectator reloading a reserved seat skips the optional offscreen warmup on the return path to save time. If a graphics fence times out during the optional offscreen warmup, the client retries that load once with the optional pass skipped. It preserves the original invitation for admission, resolution, effects and quality settings. A first use of a resource might take longer on the recovered path.

## Reproduce the Sites tests

With the multiplayer Site preview at http://127.0.0.1:19780/ and a current Node with built-in SQLite, run these from the server repository.

```sh
npm test
node --test sites-browser/bridge.test.mjs sites-relay/relay.test.mjs
node sites-browser/test.mjs
CHOKEPOINT_DIRECT=1 node sites-browser/integration.mjs --mode coop
CHOKEPOINT_RELAY_ONLY=1 node sites-browser/integration.mjs --mode versus
node sites-browser/spectator.mjs
node sites-browser/warmup.mjs
```

The first browser integration case requires direct WebRTC on loopback and interrupts it to verify automatic fallback and direct restoration. The second selects Sites relay only, checks that neither browser creates a peer connection, and takes the guest offline for 15 seconds to check bot takeover and recovery. Set CHOKEPOINT_WIRE_DELAY_MS to change the default 35 ms delay added on each leg of a mailbox request. Both use isolated profiles, test shooting and movement with eight bots and check a guest reload and host cancellation. The spectator test emulates a mobile viewer. The warmup test forces a guest graphics fence failure and checks admission with the original invitation. Avoid recording or tracing admission screens.
