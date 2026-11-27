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
| C→S | `CREATE_SESSION` | — | Server replies `SESSION_CREATED` |
| C→S | `JOIN_SESSION` | `code` | Reply `SESSION_JOINED`, `SESSION_NOT_FOUND` or `SESSION_FULL` (max 2 peers). The other peer gets `PEER_JOINED` |
| C→S, S→C | `OFFER` / `ANSWER` | `sdp: RTCSessionDescriptionInit` | Forwarded to the other peer unchanged |
| C→S, S→C | `ICE_CANDIDATE` | `candidate: RTCIceCandidateInit` | Forwarded to the other peer unchanged |
| S→C | `SESSION_CREATED` / `SESSION_JOINED` | `code` | |
| S→C | `PEER_JOINED`, `SESSION_NOT_FOUND`, `SESSION_FULL`, `PEER_DISCONNECTED` | — | `PEER_DISCONNECTED` is sent when the other peer's socket closes |
| S→C / C→S | `PING` / `PONG` | — | Heartbeat every 30 s. A socket that misses a round is terminated |

Session flow:
1. "Create" opens a temporary socket and sends `CREATE_SESSION`. It closes that socket when the code arrives; the session outlives it.
2. Both roles then open a fresh socket on `/session/[code]` and send `JOIN_SESSION`.
3. When the answerer joins, the initiator gets `PEER_JOINED`. It creates the DataChannel and sends `OFFER`.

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
| 1 | 1 | frameType | `1` = CHUNK (the only type so far; later types go in `FrameType` in `frame.ts`) |
| 2 | 16 | transferId | Raw bytes of the hex `transferId` |
| 18 | 4 | chunkIndex | u32, zero-based |
| 22 | n | payload | Bytes `[chunkIndex·chunkSize, …)` of the file |

`decodeFrame` throws `FrameError` if a frame is shorter than 22 bytes, has another version, or has an unknown frame type.

Size: `chunkSize` is 64 KiB (`CHUNK_SIZE` in `client/lib/fileSender.ts`), so a frame is at most 65 558 bytes. That is well under the SCTP message limit in current browsers (256 KiB or more). The sender applies backpressure: it pauses when `bufferedAmount` > 1 MiB and resumes on `bufferedamountlow` (256 KiB).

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

There is no whole-file hash. DTLS already protects 1:1 transfers, and mesh transfers add per-chunk hashes (subphase 2.4).
