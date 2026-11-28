# Chunx wire protocol (v2)

Chunx speaks two protocols:

- **Signaling**: JSON over a WebSocket to the signaling server. It sets up sessions and relays SDP and ICE.
- **DataChannel**: peer to peer over one ordered, reliable `RTCDataChannel` (label `chunx-transfer`). It carries JSON control messages and binary chunk frames. The server never sees this traffic.

Version 2 replaces v1. In v1 the sender sent a JSON `FILE_START`, then raw 64 KB chunks with no header, then `FILE_END`. There is no compatibility with v1: a v2 receiver ignores `FILE_START` and drops frames it can't decode.

## 1. Signaling (WebSocket, JSON text)

The types are declared once, in `signaling-server/src/protocol.ts`. That file holds types only and imports nothing. The client re-exports them from `client/lib/types.ts` with `export type … from '@signaling/protocol'`; the `@signaling/*` tsconfig path points to `../signaling-server/src/*`. Because the import is type-only, it is erased before bundling and Turbopack never resolves the file. Keep it `import type` / `export type`.

Every message is a JSON object with a `type` field.

| Direction | `type` | Fields | Notes |
|---|---|---|---|
| C→S | `CREATE_SESSION` | — | Server replies `SESSION_CREATED`. The creator is **not** a member: the session starts empty |
| C→S | `JOIN_SESSION` | `code` | Reply `JOINED`, `SESSION_NOT_FOUND` or `SESSION_FULL`. Every other member gets `PEER_JOINED`. Ignored from a socket that is already a member |
| C→S | `OFFER` / `ANSWER` | `to`, `sdp: RTCSessionDescriptionInit` | Routed to member `to` as `{ type, from, sdp }` |
| C→S | `ICE_CANDIDATE` | `to`, `candidate: RTCIceCandidateInit` | Routed to member `to` as `{ type, from, candidate }` |
| C→S | `BROADCAST_CLAIM` / `BROADCAST_RELEASE` | — | Broadcast lock, see below |
| S→C | `SESSION_CREATED` | `code` | |
| S→C | `JOINED` | `peerId`, `peers: string[]`, `broadcastHolder: string \| null` | Your own ID, the IDs of the members already there, and who holds the lock |
| S→C | `PEER_JOINED` / `PEER_LEFT` | `peerId` | Sent to every other member when someone joins, or when their socket closes |
| S→C | `SESSION_NOT_FOUND`, `SESSION_FULL` | — | Full means the session already has `MAX_PEERS` members |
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
- If the holder's socket closes, the remaining members get `PEER_LEFT` and then `BROADCAST_STATE { holder: null }`.

**Limits** (`signaling-server/src/config.ts`, overridable by environment variable):
- `MAX_PEERS` (default 8): members per session.
- `SESSION_TTL_MS` (default 60 000): a session with no members is deleted after this long. The timer starts at creation and whenever the last member leaves, and a join cancels it.
- There is no limit on how many sessions one IP address can create; the TTL only bounds how long unused ones live.

Session flow (full mesh, `client/lib/peerManager.ts`):
1. "Create" opens a temporary socket and sends `CREATE_SESSION`. It closes that socket when the code arrives; the empty session waits up to `SESSION_TTL_MS` for its first member.
2. Every member (creator or joiner) then opens a fresh socket on `/session/[code]` and sends `JOIN_SESSION`. The `?role=` query parameter no longer affects connecting.
3. The newest member connects to every peer in `JOINED.peers`: one `RTCPeerConnection` and one DataChannel per peer, and `OFFER { to }` to each. Older members wait for that newcomer's `OFFER` (they learn of it from `PEER_JOINED`) and reply `ANSWER` to its `from`. Each pair is started by exactly one side, so offers never cross. ICE candidates that arrive before the offer are kept until it does.
4. `PEER_LEFT` closes and removes that peer's connection. A connection whose state becomes `failed` or `closed`, or whose DataChannel closes, is dropped without retry and listed as failed until the peer leaves.

## 2. DataChannel

String messages are JSON control messages. `ArrayBuffer` messages are binary frames. `client/lib/peerConnection.ts` tells them apart by type.

### 2.1 Control messages (JSON text)
The types are in `client/lib/types.ts` (`DataChannelControlMessage`). `transferId` is 16 random bytes from `crypto.getRandomValues`, written as 32 lowercase hex chars (`newTransferId()` in `client/lib/frame.ts`).

| Direction | `type` | Fields |
|---|---|---|
| sender → receiver | `MANIFEST` | `transferId`, `name`, `size` (bytes), `mimeType`, `chunkSize`, `chunkCount` |
| sender → receiver | `FILE_END` | `transferId` |
| receiver → sender | `FILE_CANCEL` | `transferId`, `reason: 'declined' \| 'failed'` |

A transfer is: `MANIFEST`, then the frames for chunks `0 … chunkCount-1` in order, then `FILE_END`. `chunkCount = ceil(size / chunkSize)`, so an empty file has zero frames.

The receiver sends `FILE_CANCEL` when the user cancels the save picker (`declined`), or when the transfer fails validation or a disk write fails (`failed`). The sender stops sending and shows the result. A cancel can arrive after the sender has finished; the sender still relabels its "sent" state.

### 2.2 Binary frame

All integers are big-endian. The header is 22 bytes. `client/lib/frame.ts` implements it (`encodeFrame` / `decodeFrame`).

| Offset | Size | Field | Value |
|---|---|---|---|
| 0 | 1 | version | `2` |
| 1 | 1 | frameType | See below; all values are in `FrameType` in `frame.ts` |
| 2 | 16 | transferId | Raw bytes of the hex `transferId` |
| 18 | 4 | chunkIndex | u32, zero-based (for swarm frames: see §2.4) |
| 22 | n | payload | For CHUNK: bytes `[chunkIndex·chunkSize, …)` of the file |

Frame types: `1` CHUNK, `2` BITFIELD, `3` HAVE, `4` REQUEST, `5` CANCEL, `6` REJECT, `7` DONE, `8` HASHES. The 1:1 transfer uses only CHUNK; `fileReceiver.ts` drops every other type. Types 2–8 are the mesh broadcast messages (§2.4).

`decodeFrame` throws `FrameError` if a frame is shorter than 22 bytes, has another version, or has an unknown frame type.

Size: `chunkSize` is 64 KiB (`CHUNK_SIZE` in `client/lib/transferConstants.ts`), so a frame is at most 65 558 bytes. That is well under the SCTP message limit in current browsers (256 KiB or more). The sender applies backpressure: it pauses when `bufferedAmount` > 1 MiB and resumes on `bufferedamountlow` (256 KiB). The thresholds are `BUFFER_PAUSE_THRESHOLD` / `BUFFER_RESUME_THRESHOLD` in the same file; the mesh `Uploader` uses them too.

### 2.3 Receiver rules (`client/lib/fileReceiver.ts`)
- **MANIFEST:**
  - It is accepted only if `transferId` is 32 hex chars, `size` is an integer ≥ 0, `chunkSize` is > 0, and `chunkCount === ceil(size / chunkSize)`. Otherwise it is ignored.
  - A valid manifest starts a new current transfer and replaces any unfinished one.
- **Frames:**
  - Frames that fail to decode, or whose `transferId` isn't the current transfer's, are dropped.
  - Frames of a declined or failed transfer are dropped silently.
  - A frame for the current transfer fails it if its index isn't the next expected one, or its payload length isn't `min(chunkSize, size − index·chunkSize)`.
- **FILE_END:**
  - It is ignored unless its `transferId` matches the current transfer.
  - If fewer than `chunkCount` frames have arrived, the transfer fails; otherwise the file is finalized.
- A failure discards the data (it aborts the native file or drops the blob chunks) and sends `FILE_CANCEL` with `failed`. No partial file is saved.

There is no whole-file hash. DTLS already protects 1:1 transfers, and mesh transfers add per-chunk hashes (§2.4).

### 2.4 Swarm messages (mesh broadcast)
Not yet wired into the app (subphase 2.6). The code lives in `client/lib/swarm/`: `protocol.ts` handles encoding and checks, `verifier.ts` the hash checks, and `peerState.ts` keeps a record per remote peer.

`MANIFEST` is the JSON control message from §2.1 (same fields; `parseManifest` validates it). Every other swarm message is a binary frame (§2.2) whose `chunkIndex` field holds the value in the **index** column:

| Message | frameType | index | payload | Sent by |
|---|---|---|---|---|
| `PIECE` | 1 (CHUNK) | chunk | The chunk's bytes, exactly `min(chunkSize, size − index·chunkSize)` | Anyone holding a verified chunk, in reply to `REQUEST` |
| `BITFIELD` | 2 | 0 | `ceil(chunkCount / 8)` bytes. Chunk i is bit `0x80 >> (i % 8)` of byte `i >> 3`, and unused trailing bits are 0 | Every peer, in full, when it joins the broadcast |
| `HAVE` | 3 | chunk | empty | A peer that has just verified and stored a chunk |
| `REQUEST` | 4 | chunk | empty | A peer asking for one chunk |
| `CANCEL` | 5 | chunk | empty | A peer that no longer needs a requested chunk |
| `REJECT` | 6 | chunk | empty | A peer that can't serve a `REQUEST`, or the broadcaster while seeding (below) |
| `DONE` | 7 | 0 | empty | A peer that holds every chunk |
| `HASHES` | 8 | first chunk | n × 32-byte SHA-256 digests of chunks `index … index+n−1`, with 1 ≤ n ≤ 2048 | The broadcaster only, directly to each receiver |

**Shape** (`decodeSwarmMessage` throws `FrameError`): `HAVE`/`REQUEST`/`CANCEL`/`REJECT`/`DONE` with a payload, `DONE`/`BITFIELD` with a non-zero index, and a `HASHES` payload that isn't 1–2048 whole digests.

**Rules** (`validateSwarmMessage` returns a drop reason):
- A message whose `transferId` isn't the current transfer's is dropped.
- An index ≥ `chunkCount`, a `PIECE` of the wrong length, a `BITFIELD` of the wrong length or with trailing bits set, or a `HASHES` run past the last chunk is dropped.
- `MANIFEST` and `HASHES` are accepted only when they come straight from the broadcaster's `peerId`, never when another peer passes them on. For a hash index that already has one, the first hash wins.
- The broadcaster hashes each chunk the first time it reads it, and sends that run's `HASHES` to every receiver **before** any of the run's chunks go out to anyone. This adds 32 bytes per 64 KiB chunk (about 0.05%).
- A receiver checks every `PIECE` against its hash before storing, announcing or passing it on, and sends `HAVE` only for verified chunks. A chunk that fails is dropped, requested again from another peer and counted against its sender.
- A `PIECE` whose hash hasn't arrived yet is held unverified (64 at most; past that it is dropped and requested again). When its hash arrives it is accepted or rejected.

**Scheduling** (`swarm/scheduler.ts`, `swarm/uploader.ts`; these change no message formats):
- Receivers request the rarest chunks first (at random for their first 4), keeping 2–32 requests open per peer, sized from that peer's throughput. They ask other receivers before the broadcaster. A non-broadcaster peer is asked only for chunks whose hash the receiver already holds, so nothing waits unverified.
- A peer is never asked twice for the same chunk. A `REJECT` excludes that pair until some peer leaves.
- Endgame: once the missing chunks are no more than the open requests, each is also asked of other holders. When the first verified copy arrives, `CANCEL` goes to the rest.
- Requests are answered round-robin across peers, oldest first. A channel above 1 MiB `bufferedAmount` waits.
- **Seeding:** until every chunk has gone out once, the broadcaster answers a `REQUEST` for a chunk it has already sent with `REJECT`, and the receiver fetches it from the peer that holds it. If the only peer that got a chunk leaves before anyone else holds it, the chunk counts as unsent again.
