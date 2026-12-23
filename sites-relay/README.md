# Private Frimas relay

The Sites Worker calls `relay(request, env)` only on `POST /wire`. The Site's access policy is the outer boundary. The caller must enforce any additional authorization required for the hosted audience before dispatching. This endpoint assumes same-origin JSON requests with an Origin header. It has no discovery API and does not grant a game seat.

A row represents one channel identified by a room UUID and a role of `guest`, `guest1` through `guest9`, or `spectator`. Each channel carries one latest outbound batch per side. The browser running the match owns the simulation and admission rules. Its game worker validates the invite or reconnect token even after a successful transport claim.

## Exchange

Use independent 32-byte random secrets encoded as unpadded base64url. Send them only in the JSON body over HTTPS. Keep credentials, invitations, game commands and snapshots out of logs. The relay hashes access keys and invitation secrets before binding them to D1. It stores the supplied batch strings as received, so protect sensitive payloads on the client before submitting them.

Every request includes `room`, `key` and `op`. Put `role` in each batch item or at the top level of a single exchange. The host key is shared by the host’s mailboxes in this room. A peer key is unique to one role and invitation.

| Operation | Sender | Additional fields | Effect |
| --- | --- | --- | --- |
| `offer` | Host | `invite` | Create a channel. A repeat keeps the claim and original five-minute invite deadline. A new invitation atomically replaces the peer and clears both inboxes. |
| `claim` | Peer | `invite` | The first matching claim wins. A retry with its original peer key is idempotent. |
| `x` | Either | `side` = `host` or `peer`, `seq`, `ack`, `data` | Exchange the latest cumulative batch in one D1 operation. |
| `batch` | Host | `items` | Exchange up to ten unique numbered guests and a spectator combined. Each entry is authorized and acknowledged separately. |
| `peek` | Host | `side`, `invite`, `ack` | Read a waiting channel without renewing its lease. |
| `end` | Host | Optional `invite` | Delete just this channel. |

Provide the current `invite` on host `x` and `end` requests to reject delayed requests after a replacement. Serialize changes to the offered invitation. All requests return JSON with caching disabled. Successful exchange replies contain the other side’s `seq`, `ack`, `data`, and a `connected` boolean indicating whether the channel has been claimed. A successful batch returns an ordered `items` array of exchange replies, with `null` for each unauthorized or expired mailbox. Each request item must contain only `role`, `invite`, `seq`, `ack` and `data`. The server verifies the entire shape and size before submitting any statements. The existing 200 KiB request limit and 64,000-byte data limit per seat apply. Batching groups the database round trip and still executes one statement per seat. Other successful operations except `peek` return an empty object. Denied single exchanges return 403. Database failure returns 503.

Increase `seq` from 1 for every changed batch. Repeating a sequence cannot replace its bytes. Retain unacknowledged messages inside each newer batch and ignore duplicate delivery. The first `ack` is 0. Advance it only after accepting the other side’s batch. Preserve sequence counters when resuming the same channel. Bound each serialized `data` string to 64,000 UTF-8 bytes. The empty string is valid.

Keep exchanging while waiting for a guest. Sixty seconds without a host offer or exchange expires the channel even if a peer continues polling. Expired rows become inaccessible immediately. Each new offer removes up to 32 expired rows. At most 128 channel rows coexist. This storage guard does not establish live match capacity. Closing the host tab stops the simulation.

## Phase 14 local diagnostics

The browser measures the complete HTTP exchange. A numeric `Server-Timing` metric named `relay` measures time spent inside the exchange handler, including the database call. A missing metric is unknown. The two durations overlap.

An independent same-origin `POST /host-check` accepts only an empty body or 128 KiB of synthetic data with type `application/octet-stream`. The handler counts bytes up to the cap, discards the body and returns 204. It has no D1 or R2 access and takes no room, seat or invitation parameters. The voluntary lobby comparison sends three rounded measurements to the host through the normal match channel.

## Validation

Run `node --test sites-relay/relay.test.mjs` with Node 25. The tests use an isolated in-memory SQLite database through `local-db.mjs`. The deployed D1 schema is managed by the Sites checkout’s Drizzle migration. Keep `schema.sql` in sync for these local tests. Bundle only `relay.js` into the Worker. The test adapter does not simulate D1 placement, production queries per second, or internet latency.
