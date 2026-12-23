# Frimas browser host

The private multiplayer Site uses this mode for games between friends. The host runs the official Frimas simulation and the server's private room logic inside a dedicated Web Worker. Each match has its own worker. The host can inspect or change its local execution, including any hidden game state. Use the separate Node service for a match that must survive a host tab closing, device sleep or browser throttling.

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

Press F2 in a match to see Host, Direct or Sites and the measured round trip. Direct is most useful on a shared network. Separate home networks often need the relay, which can add substantial latency. Polling uses D1 reads and writes while a room is active. Even a direct connection checks the mailbox periodically for recovery. There is no host migration, ranked integrity guarantee or background uptime guarantee.

## Reproduce the Sites tests

With the multiplayer Site preview at http://127.0.0.1:19780/ and a current Node with built-in SQLite, run these from the server repository.

```sh
npm test
node --test sites-relay/relay.test.mjs
node sites-browser/test.mjs
CHOKEPOINT_DIRECT=1 node sites-browser/integration.mjs --mode coop
CHOKEPOINT_RELAY_ONLY=1 node sites-browser/integration.mjs --mode versus
node sites-browser/spectator.mjs
```

The first browser integration case requires direct WebRTC on loopback and interrupts it to verify automatic fallback. The second disables WebRTC and takes the guest offline for 15 seconds to check bot takeover and recovery. Both use isolated profiles, test shooting and movement with eight bots and check a guest reload and host cancellation. The last test emulates a mobile spectator. Avoid recording or tracing admission screens.
