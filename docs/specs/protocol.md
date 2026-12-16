# Chunx wire protocol (v2)

Chunx speaks two protocols:

- **Signaling**: JSON over a WebSocket to the signaling server. It sets up sessions and relays SDP and ICE.
- **DataChannel**: peer to peer over one ordered, reliable `RTCDataChannel` (label `chunx-transfer`). It carries JSON control messages and binary chunk frames. The server never sees this traffic.

Version 2 replaces v1. In v1 the sender sent a JSON `FILE_START`, then raw 64 KB chunks with no header, then `FILE_END`. There is no compatibility with v1: a v2 peer ignores `FILE_START` and drops frames it can't decode. (The interim v2 1:1 path, `MANIFEST` + `CHUNK` frames in order + `FILE_END`/`FILE_CANCEL`, was replaced by the broadcast flow in §2.3.)

## 1. Signaling (WebSocket, JSON text)

The types are declared once, in `signaling-server/src/protocol.ts`. That file holds types only and imports nothing. The client re-exports them from `client/lib/types.ts` with `export type … from '@signaling/protocol'`; the `@signaling/*` tsconfig path points to `../signaling-server/src/*`. Because the import is type-only, it is erased before bundling and Turbopack never resolves the file. Keep it `import type` / `export type`.

Every message is a JSON object with a `type` field.

| Direction | `type` | Fields | Notes |
|---|---|---|---|
| C→S | `CREATE_SESSION` | — | Server replies `SESSION_CREATED` or `RATE_LIMITED`. The creator is **not** a member: the session starts empty |
| C→S | `JOIN_SESSION` | `code` | Reply `JOINED`, `SESSION_NOT_FOUND`, `SESSION_FULL` or `RATE_LIMITED`. Every other member gets `PEER_JOINED`. Ignored from a socket that is already a member |
| C→S | `RESUME_SESSION` | `code`, `peerId`, `resumeToken`, `holding: boolean` | Rebinds a new socket to an existing member, or restores a session the server lost (see **Reconnecting**). Reply `RESUMED`, `RESUME_FAILED` or `RATE_LIMITED`. Ignored from a socket that is already a member |
| C→S | `OFFER` / `ANSWER` | `to`, `sdp: RTCSessionDescriptionInit` | Routed to member `to` as `{ type, from, sdp }` |
| C→S | `ICE_CANDIDATE` | `to`, `candidate: RTCIceCandidateInit` | Routed to member `to` as `{ type, from, candidate }` |
| C→S | `BROADCAST_CLAIM` / `BROADCAST_RELEASE` | — | Broadcast lock, see below |
| S→C | `SESSION_CREATED` | `code` | 6 characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (no `0/O/1/I`), about 1.07 billion codes, drawn with a CSPRNG |
| S→C | `JOINED` | `peerId`, `resumeToken`, `peers: string[]`, `broadcastHolder: string \| null` | Your own ID, the secret that resumes it (22 base64url chars, 16 random bytes), the IDs of the members already there, and who holds the lock |
| S→C | `RESUMED` | `connect: string[]` | You are the same member again. The messages held for you follow, in order. Offer to each peer in `connect` (only ever non-empty in a restored session) |
| S→C | `RESUME_FAILED` | — | You are no longer a member: join again as a new one |
| S→C | `PEER_JOINED` / `PEER_LEFT` | `peerId` | Sent to every other member when someone joins, or leaves (see **Reconnecting** for when that is) |
| S→C | `SESSION_NOT_FOUND` | — | |
| S→C | `SESSION_FULL` | `max: number` | The session already has `max` (`MAX_PEERS`) members |
| S→C | `RATE_LIMITED` | `retryAfterMs: number` | A create, join or resume refused under **Limits**; nothing changed. Try again after `retryAfterMs` (whole seconds, at least 1000) |
| S→C | `OFFER` / `ANSWER` | `from`, `sdp` | |
| S→C | `ICE_CANDIDATE` | `from`, `candidate` | |
| S→C | `BROADCAST_GRANTED` | — | To the claimer |
| S→C | `BROADCAST_DENIED` | `holder` | To the claimer; `holder` is the current holder's `peerId` |
| S→C | `BROADCAST_STATE` | `holder: string \| null` | To every member whenever the holder changes |
| S→C / C→S | `PING` / `PONG` | — | Heartbeat every 30 s. A socket that misses a round is terminated |

**Peer IDs.** The server assigns each member a `peerId` when it joins: 8 random base64url characters, unique within the session, carrying nothing about the user. A socket belongs to at most one session.

**Routing.** The server never reads SDP or ICE payloads. It rebuilds the message with the sender's `from` in place of `to`, so other fields are not forwarded. A message with a missing or unknown `to`, addressed to the sender itself, or sent by a socket that isn't a member is dropped.

**Broadcast lock.** One member per session may broadcast at a time.
- `BROADCAST_CLAIM` when the lock is free: the claimer gets `BROADCAST_GRANTED`, then every member (claimer included) gets `BROADCAST_STATE { holder }`.
- Claim by the current holder: `BROADCAST_GRANTED` again, no state message. Claim by anyone else: `BROADCAST_DENIED { holder }`.
- `BROADCAST_RELEASE` from the holder frees the lock and every member gets `BROADCAST_STATE { holder: null }`; from anyone else it is ignored.
- A holder whose socket drops keeps the lock through its grace period. If it leaves (at once, or when the grace period ends), the remaining members get `PEER_LEFT` and then `BROADCAST_STATE { holder: null }`.
- After a server restart, see **Reconnecting** for how the lock is rebuilt.

**Reconnecting** (`signaling-server/src/sessionManager.ts`, client `lib/signalingClient.ts` and `lib/sessionConnection.ts`).
- **Leaving or dropping.** A socket closed with code 1000 (the client closed it) or 1001 (its page went away) leaves at once. Any other close, a dropped connection (1006) or a missed heartbeat, starts a **grace period** of `GRACE_MS`. During it the member keeps its `peerId`, its place (it counts toward `MAX_PEERS`) and the lock, and nobody is told. Messages to it are held, at most `RESUME_QUEUE_MAX`; one more ends the grace period at once. When the grace period ends, the others get `PEER_LEFT`.
- **Client.** After an unexpected close the client reconnects with backoff: 0.5 s doubling to 10 s, each delay varied by ±20%. It also reconnects if it has heard nothing for 70 s. It closes a socket it gives up on with code 4000, so the server holds its place. On each new socket it sends `RESUME_SESSION` with the `peerId` and `resumeToken` from `JOINED`, plus `holding: true` if it is broadcasting. Messages it sends meanwhile wait until `RESUMED`. A claim with no answer after 10 s fails on the client. WebRTC links are not touched by any of this.
- **Resume.** With a known member and the right token, the server binds the new socket and sends `RESUMED { connect: [] }`, then the held messages. If the member's old socket still looks open (the server hasn't noticed it died), the server unbinds it first, then terminates it.
- **Restore.** A server restart forgets every session. A `RESUME_SESSION` for an unknown `code` recreates that session with the resumer as a member, keeping its `peerId` and token. For `GRACE_MS` after that, the server lets in other members who resume with a `peerId` it doesn't know (if the `peerId` is well-formed and unused, and the session isn't full). Members that rejoin this way are already connected to each other, so nobody is told about them. Anyone who joined the recreated session with `JOIN_SESSION` in the meantime gets `PEER_JOINED` for each one who comes back, and is listed in that member's `RESUMED.connect`, so the returning member makes the offer. A member that resumes with `holding: true` while the lock is free takes it, and everyone gets `BROADCAST_STATE`. When the window closes with the lock still free, everyone gets `BROADCAST_STATE { holder: null }`. That ends receive runs whose sender finished or never came back.
- **Rate limits.** A resume of a member the server still holds is never rate-limited, but a restore counts as a join (see **Limits**). A client refused with `RATE_LIMITED` while resuming keeps its socket and sends `RESUME_SESSION` again after `retryAfterMs`; refused on its first `JOIN_SESSION`, it stops and says so.
- **Failure.** `RESUME_FAILED` covers a wrong token, a malformed request, and a member who is gone (its grace period ended) from a session that isn't being restored. The client shows that it is out of the session. If it holds no transfer it joins again at once as a new member; otherwise it asks first.

**Limits** (`signaling-server/src/config.ts`, overridable by environment variable):
- `MAX_PEERS` (default 8): members per session.
- `SESSION_TTL_MS` (default 60 000): a session with no members is deleted after this long. The timer starts at creation and whenever the last member leaves (members in their grace period still count), and a join cancels it.
- `GRACE_MS` (default 15 000): how long a dropped member keeps its place, and how long a restored session accepts its old members back.
- `RESUME_QUEUE_MAX` (default 256) and `RESUME_QUEUE_MAX_BYTES` (default 1 MiB, counted as JSON length): messages held for a member in its grace period.
- `MAX_SESSIONS` (default 10 000): sessions the server holds. Past it, `CREATE_SESSION` and a restore that would create a session get `RATE_LIMITED` (60 s).
- `MAX_PAYLOAD` (default 64 KiB): largest WebSocket message. A bigger one closes the socket with 1009, which starts a grace period like any unexpected close.
- `MESSAGE_RATE` / `MESSAGE_BURST` (default 50 a second, bursts of 200): messages per socket. One more closes the socket with 1008 (again a grace period, not a leave).
- Per client IP address, as token buckets that refill evenly over a minute (the number is also the burst):
  - `CREATE_LIMIT` (default 10): `CREATE_SESSION`s.
  - `JOIN_LIMIT` (default 30): `JOIN_SESSION`s, plus `RESUME_SESSION`s that restore a session or rejoin a restored one.
  - `FAILED_JOIN_LIMIT` (default 10): joins for an unknown code and failed resumes. While it is used up, **every** `JOIN_SESSION` and `RESUME_SESSION` from that address gets `RATE_LIMITED`, even for a real code, so a guesser learns nothing more. Ten guesses a minute against, say, 1 000 live sessions find one about every ten weeks from one address.
- `ALLOWED_ORIGINS` (default empty): comma-separated origins allowed to open a socket. Empty allows all (development). Otherwise a socket with another `Origin`, or none, is refused with HTTP 403.
- `TRUST_PROXY` (default 0): reverse proxies in front of the server. With N > 0, the client's address is the Nth entry from the end of `X-Forwarded-For`; with 0 the header is ignored, because a client can write anything in it.

Session flow (full mesh, `client/lib/peerManager.ts`):
1. "Create" opens a temporary socket and sends `CREATE_SESSION`. It closes that socket when the code arrives; the empty session waits up to `SESSION_TTL_MS` for its first member.
2. Every member (creator or joiner) then opens a fresh socket on `/session/[code]` and sends `JOIN_SESSION`. The `?role=` query parameter no longer affects connecting.
3. The newest member connects to every peer in `JOINED.peers`: one `RTCPeerConnection` and one DataChannel per peer, and `OFFER { to }` to each. Older members wait for that newcomer's `OFFER` (they learn of it from `PEER_JOINED`) and reply `ANSWER` to its `from`. Each pair is started by exactly one side, so offers never cross. ICE candidates that arrive before the offer are kept until it does.
4. Losing the signaling socket doesn't touch any connection: the member resumes (above). `PEER_LEFT` closes and removes that peer's connection. A connection whose state becomes `failed` or `closed`, or whose DataChannel closes, is dropped without retry and listed as failed until the peer leaves. Only answering an offer is tried again, once, and only if it failed before the `ANSWER` was sent: a new connection then answers the same `OFFER`. A peer dropped for sending bad chunks (§2.4), or whose verification code the user marked as not matching, is closed and listed the same way, so nothing more passes between the two. A member that reloads joins again with a new `peerId`, so it counts as a new peer.

## 2. DataChannel

String messages are JSON control messages. `ArrayBuffer` messages are binary frames. `client/lib/peerConnection.ts` tells them apart by type.

### 2.1 Control messages (JSON text)
The types are in `client/lib/types.ts` (`DataChannelControlMessage`). `transferId` is 16 random bytes from `crypto.getRandomValues`, written as 32 lowercase hex chars (`newTransferId()` in `client/lib/frame.ts`). A string that isn't JSON is ignored.

| Direction | `type` | Fields |
|---|---|---|
| broadcaster → each receiver | `MANIFEST` | `transferId`, `name`, `size` (bytes), `mimeType`, `chunkSize`, `chunkCount` |
| receiver → every peer, or broadcaster → each receiver | `LEAVE` | `transferId`, optional `reason` (broadcaster only) |

`chunkCount = ceil(size / chunkSize)`, so an empty file has zero chunks. `readManifest` (`swarm/protocol.ts`) accepts a manifest only if `transferId` is 32 hex chars, `name` is a string of at most 1024 characters and `mimeType` one of at most 255, `chunkSize` is exactly 64 KiB (`CHUNK_SIZE`), `size` is a safe integer from 0 to 64 GiB (`MAX_FILE_SIZE`), and `chunkCount` matches. Anything else is dropped with a logged reason before any per-chunk state exists. A sender refuses a file over 64 GiB, or with a longer name, before it claims the lock.

A string message longer than 64 KiB (`MAX_CONTROL_MESSAGE`) is ignored without being parsed.

`LEAVE` from a receiver means it is out of that transfer: it declined, its storage failed, or it gave up after the broadcaster left (§2.3). A receiver also answers a `MANIFEST` with `LEAVE` (for that `transferId`) while it is still finishing a broadcast whose sender left. Peers drop it from the transfer, and the broadcaster stops waiting for its `DONE`. `LEAVE` from the broadcaster means the broadcast is over: it cancelled, or, with `reason: "file-unreadable"`, its copy of the file could no longer be read (§2.3). Receivers show that reason and ignore any `reason` they don't know, or one from a receiver. The broadcaster's channel closing instead means it left (§2.3).

### 2.2 Binary frame

All integers are big-endian. The header is 22 bytes. `client/lib/frame.ts` implements it (`encodeFrame` / `decodeFrame`).

| Offset | Size | Field | Value |
|---|---|---|---|
| 0 | 1 | version | `2` |
| 1 | 1 | frameType | See below; all values are in `FrameType` in `frame.ts` |
| 2 | 16 | transferId | Raw bytes of the hex `transferId` |
| 18 | 4 | chunkIndex | u32, zero-based (for swarm frames: see §2.4) |
| 22 | n | payload | For CHUNK: bytes `[chunkIndex·chunkSize, …)` of the file |

Frame types: `1` CHUNK, `2` BITFIELD, `3` HAVE, `4` REQUEST, `5` CANCEL, `6` REJECT, `7` DONE, `8` HASHES. They are the broadcast messages in §2.4; CHUNK carries a `PIECE`.

`decodeFrame` throws `FrameError` if a frame is shorter than 22 bytes, has another version, or has an unknown frame type.

Size: `chunkSize` is 64 KiB (`CHUNK_SIZE` in `client/lib/transferConstants.ts`), so a frame is at most 65 558 bytes. That is well under the SCTP message limit in current browsers (256 KiB or more). Whoever serves chunks applies backpressure: it stops when `bufferedAmount` (plus the chunks it is still reading) is over 1 MiB, and resumes on `bufferedamountlow` (256 KiB). The thresholds are `BUFFER_PAUSE_THRESHOLD` / `BUFFER_RESUME_THRESHOLD` in the same file, used by the swarm `Uploader`/`PieceServer` and `swarm/channel.ts`.

### 2.3 Broadcast flow (`client/lib/swarm/session.ts`)
A file always goes out as a broadcast; a 1:1 transfer is a broadcast to one receiver. Only one broadcast runs per session at a time (the signaling lock, §1).

1. **Claim.** The broadcaster sends `BROADCAST_CLAIM`. On `BROADCAST_GRANTED`, the receivers are the peers whose DataChannel is open at that moment. Each one gets `MANIFEST`, then a full `BITFIELD`. With no receivers, the lock is released at once.
2. **Join.** Every member receives automatically. A `MANIFEST` starts a receive run if no run is active and the lock holder is unknown or is the manifest's sender. The receiver creates its chunk store, then sends its `BITFIELD` to every connected peer, and later to every peer whose channel opens while it runs. A receiver adds another receiver to the transfer when that peer's `BITFIELD` arrives; before that it ignores the peer's frames. On adding it, the receiver sends its own `BITFIELD` back if it has stored chunks since it last sent one to that peer: the peer can't have seen `HAVE`s from before it was added.
   - **Late joiners.** A peer whose channel to the broadcaster opens mid-broadcast becomes a receiver. It gets `MANIFEST`, the full `BITFIELD`, then every `HASHES` message sent so far, in order. The broadcaster waits for its `DONE` too.
   - **Space.** Before creating an OPFS store, a receiver compares the browser's storage estimate (`quota - usage`) with `size`. For a file of 1 GiB or more that leaves under 256 MiB spare, it first asks for persistent storage and estimates again. A file that still doesn't fit fails the run before anything is requested, and the receiver sends `LEAVE`. One that fits with under 256 MiB spare goes ahead with a warning.
   - After the broadcaster has left, nobody can send a newcomer trusted hashes, so it is turned away: nobody sends it a `MANIFEST`, and receivers don't send it their `BITFIELD`.
3. **Early frames.** A frame for an unknown transfer that arrives while no run is active is buffered (1024 frames at most). The buffer is replayed when that transfer's `MANIFEST` arrives, and cleared when any run starts. This covers another receiver's `BITFIELD` overtaking the broadcaster's `MANIFEST` on a different channel.
4. **Transfer.** The swarm messages and rules of §2.4.
5. **Done.** A receiver holding every chunk sends `DONE` to its peers and exports the file (a download, or a file the user picked). It keeps serving chunks until the broadcast ends.
6. **End.** Once every receiver has sent `DONE` or `LEAVE`, or dropped its channel, the broadcaster sends `BROADCAST_RELEASE`. A receive run ends when the lock changes away from its broadcaster (`BROADCAST_STATE`), or on `LEAVE` from the broadcaster. A receiver whose file is incomplete then discards it. A complete one releases its store after the export.
7. **Cancel.** The broadcaster sends `LEAVE` to each receiver and `BROADCAST_RELEASE`. The in-band `LEAVE` follows the `MANIFEST` on the same ordered channel, so a receiver can't miss the cancel even if `BROADCAST_STATE` reaches it before the `MANIFEST`.
   - **Unreadable file.** If reading the file fails with `NotFoundError`, `NotReadableError`, `SecurityError` or `NotAllowedError` (moved, changed, deleted, drive removed), the broadcaster ends the same way, with `LEAVE { reason: "file-unreadable" }`. Any other read error is answered with `REJECT` and retried when the chunk is asked for again. The broadcaster gives up the same way once reads have failed for 10 s (`readFailMs`) without one succeeding. A hash run whose read failed is not cached, so a retry reads it again.
8. **Sender leaves.** The broadcaster's channel closes without a `LEAVE`, e.g. it closed its page. Leaving the session doesn't release the lock. The server releases it when the socket closes (or, if the connection just dropped, when its grace period ends), after `PEER_LEFT`, so receivers learn that the sender left before the lock change reaches them. Receivers then finish among themselves and ignore the lock from then on.
   - A complete receiver keeps serving until every peer in its swarm is complete (or gone), then ends.
   - A receiver missing a chunk that no connected peer holds, or whose hash it lacks, gives up once that has lasted 3 s (`settleMs`). It sends `LEAVE` and ends with an error saying how many chunks (and MB) can't be recovered.
   - While a receiver is still finishing, a new broadcast's `MANIFEST` gets `LEAVE` back, and the receiver can't start a broadcast itself.

A receiver that leaves (`LEAVE`, or its channel closes) is removed from every other receiver's swarm. The others re-ask other peers for whatever they had requested from it (§2.4).

### 2.4 Swarm messages (mesh broadcast)
The code lives in `client/lib/swarm/`: `protocol.ts` handles encoding and checks, `verifier.ts` the hash checks, `peerState.ts` keeps a record per remote peer, and `sendRun.ts` / `receiveRun.ts` run the two sides.

`MANIFEST` is the JSON control message from §2.1 (same fields; `parseManifest` validates it). Every other swarm message is a binary frame (§2.2) whose `chunkIndex` field holds the value in the **index** column:

| Message | frameType | index | payload | Sent by |
|---|---|---|---|---|
| `PIECE` | 1 (CHUNK) | chunk | The chunk's bytes, exactly `min(chunkSize, size − index·chunkSize)` | Anyone holding a verified chunk, in reply to `REQUEST` |
| `BITFIELD` | 2 | 0 | `ceil(chunkCount / 8)` bytes. Chunk i is bit `0x80 >> (i % 8)` of byte `i >> 3`, and unused trailing bits are 0 | Every peer, in full, when it joins the broadcast |
| `HAVE` | 3 | chunk | empty | A peer that has just verified and stored a chunk |
| `REQUEST` | 4 | chunk | empty | A peer asking for one chunk |
| `CANCEL` | 5 | chunk | empty | A peer that no longer needs a requested chunk |
| `REJECT` | 6 | chunk | empty | A peer that can't serve a `REQUEST` (including a failed read), or the broadcaster while seeding (below) |
| `DONE` | 7 | 0 | empty | A peer that holds every chunk |
| `HASHES` | 8 | first chunk | n × 32-byte SHA-256 digests of chunks `index … index+n−1`, with 1 ≤ n ≤ 2048 | The broadcaster only, directly to each receiver |

**Shape** (`decodeSwarmMessage` throws `FrameError`): `HAVE`/`REQUEST`/`CANCEL`/`REJECT`/`DONE` with a payload, `DONE`/`BITFIELD` with a non-zero index, and a `HASHES` payload that isn't 1–2048 whole digests.

**Rules** (`validateSwarmMessage` returns a drop reason):
- A message whose `transferId` isn't the current transfer's is dropped.
- An index ≥ `chunkCount`, a `PIECE` of the wrong length, a `BITFIELD` of the wrong length or with trailing bits set, or a `HASHES` run past the last chunk is dropped.
- `MANIFEST` and `HASHES` are accepted only when they come straight from the broadcaster's `peerId`, never when another peer passes them on. For a hash index that already has one, the first hash wins.
- The broadcaster hashes chunks in runs of 64 (`HASH_RUN`), the first time a run is needed, and sends that run's `HASHES` to every receiver **before** any of the run's chunks go out to anyone. This adds 32 bytes per 64 KiB chunk (about 0.05%).
- A receiver checks every `PIECE` against its hash before storing, announcing or passing it on, and sends `HAVE` only for verified chunks. A chunk that fails is dropped, requested again from another peer and counted against its sender. After 3 failed chunks (`maxCorrupt`) from one receiver, the receiver stops using that peer and closes its connection (§1, step 4). The broadcaster is never dropped this way.
- A `PIECE` whose hash hasn't arrived yet is held unverified (64 at most; past that it is dropped and requested again). When its hash arrives it is accepted or rejected.

**Scheduling** (`swarm/scheduler.ts`, `swarm/uploader.ts`; these change no message formats):
- Receivers request the rarest chunks first (at random for their first 4), from the 1024 chunks after their lowest missing one (the whole file only when nothing there can be asked), keeping 2–32 requests open per peer, sized from that peer's throughput. They ask other receivers before the broadcaster. A non-broadcaster peer is asked only for chunks whose hash the receiver already holds, so nothing waits unverified.
- A peer is asked for a chunk at most once while that request is open or answered. A `REJECT` excludes that pair for 2 s (`retryMs`), or until some peer leaves.
- **Timeouts:** a request unanswered for `4 ×` the time that peer's open requests should take at its measured throughput is cancelled (`CANCEL`) and excluded like a `REJECT`. The limit is clamped to 3–30 s, and is 10 s while the peer has sent nothing within the last 5 s. Each timeout halves that peer's pipeline (at least 2), and each chunk it then delivers adds one back.
- Endgame: once the missing chunks are no more than the open requests, each is also asked of other holders. When the first verified copy arrives, `CANCEL` goes to the rest.
- Requests are answered round-robin across peers, oldest first. A channel above 1 MiB `bufferedAmount` waits.
- **Seeding:** until every chunk has gone out once, the broadcaster answers a `REQUEST` for a chunk it has already sent with `REJECT`, and the receiver fetches it from the peer that holds it. If the only peer that got a chunk leaves before anyone else holds it, the chunk counts as unsent again.
