# Private Frimas relay

The Sites Worker calls `relay(request, env)` only on `POST /wire`. The Site's access policy is the outer boundary. The caller must enforce any additional authorization required for the hosted audience before dispatching. This endpoint assumes same-origin JSON requests with an Origin header. It has no discovery API and does not grant a game seat.

A row represents one channel identified by a room UUID and the role `guest` or `spectator`. Each channel carries one latest outbound batch per side. The browser running the match owns the simulation and admission rules. Its game worker validates the invite or reconnect token even after a successful transport claim.

## Exchange

Use independent 32-byte random secrets encoded as unpadded base64url. Send them only in the JSON body over HTTPS. Keep credentials, invitations, game commands and snapshots out of logs. The relay hashes access keys and invitation secrets before binding them to D1. It stores the supplied batch strings as received, so protect sensitive payloads on the client before submitting them.

Every request includes `room`, `role`, `key` and `op`. A room uses the same host key for both roles. A peer key is unique to one role and invitation.

| Operation | Sender | Additional fields | Effect |
| --- | --- | --- | --- |
| `offer` | Host | `invite` | Create a channel. A repeat keeps the claim and original five-minute invite deadline. A new invitation atomically replaces the peer and clears both inboxes. |
| `claim` | Peer | `invite` | The first matching claim wins. A retry with its original peer key is idempotent. |
| `x` | Either | `side` = `host` or `peer`, `seq`, `ack`, `data` | Exchange the latest cumulative batch in one D1 operation. |
| `end` | Host | Optional `invite` | Delete just this channel. |

Provide the current `invite` on host `x` and `end` requests to reject delayed requests after a replacement. Serialize changes to the offered invitation. All requests return JSON with caching disabled. Successful exchange replies contain the other side’s `seq`, `ack`, `data`, and a `connected` boolean indicating whether the channel has been claimed. The other operations return an empty object on success. Denied access returns 403. Database failure returns 503.

Increase `seq` from 1 for every changed batch. Repeating a sequence cannot replace its bytes. Retain unacknowledged messages inside each newer batch and ignore duplicate delivery. The first `ack` is 0. Advance it only after accepting the other side’s batch. Preserve sequence counters when resuming the same channel. Bound each serialized `data` string to 64,000 UTF-8 bytes. The empty string is valid.

Keep exchanging while waiting for a guest. Sixty seconds without a host offer or exchange expires the channel even if a peer continues polling. Expired rows become inaccessible immediately. Each new offer removes up to 32 expired rows. At most 128 channel rows coexist. This storage guard does not establish live match capacity. Closing the host tab stops the simulation.

## Validation

Run `node --test sites-relay/relay.test.mjs` with Node 25. The tests use an isolated in-memory SQLite database through `local-db.mjs`. The deployed D1 schema is managed by the Sites checkout’s Drizzle migration. Keep `schema.sql` in sync for these local tests. Bundle only `relay.js` into the Worker. The test adapter does not simulate D1 placement, production queries per second, or internet latency.
