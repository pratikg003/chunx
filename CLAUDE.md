# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Chunx is a peer-to-peer file sharing app: two browsers exchange files directly over a WebRTC DataChannel. The server only does signaling (session codes + SDP/ICE relay) and never sees file data. Two independent packages, each with its own `pnpm-lock.yaml` (no root workspace):

- `client/` — Next.js 16 (**Pages Router**), React 19, TypeScript, Tailwind v4. Path alias `@/*` → `client/*`.
- `signaling-server/` — Node + `ws`, plain `tsc` to `dist/`, listens on `PORT` (default 8081), `GET /health` for health checks.

## Commands

Run from inside each package directory; use pnpm.

```bash
# signaling-server/
pnpm dev                    # runs src/index.ts via `pnpm dlx ts-node`
pnpm build && pnpm start    # tsc -> dist/, node dist (no local typescript dep; needs a global tsc)
pnpm test                   # vitest run

# client/
pnpm dev                    # next dev (port 3000)
pnpm build && pnpm start
pnpm lint                   # eslint (next core-web-vitals + typescript configs)
npx tsc --noEmit            # typecheck
pnpm test                   # vitest run (happy-dom env, lib/**/*.test.ts)
pnpm e2e                    # Playwright: 1:1 transfer, 4-peer mesh, OPFS chunk store; starts its own servers (ports 8091/3100)
E2E_LARGE=1 pnpm e2e        # also runs the ~100 MB flow-control transfer
pnpm exec playwright install chromium   # once, before the first e2e run
```

Unit tests (Vitest) sit next to the code as `*.test.ts`. Server tests call `sessionManager`/`relay` directly with fake sockets; client tests use a fake `RTCDataChannel`, a stubbed `showSaveFilePicker`, and fake signaling/links for `PeerManager`. The server's `tsconfig.json` excludes `*.test.ts` from the build. The Playwright tests are the regression check for every roadmap subphase. In `client/e2e/transfer.spec.ts`, two Chromium contexts create and join a session, and one sends a seeded random file to the other. The receiver is forced onto the blob-download path, and the test compares SHA-256 hashes. `client/e2e/mesh.spec.ts` joins four contexts and checks that all 6 pairs connect with matching verification codes, and that the rest stay connected when one leaves. `client/e2e/chunk-store.spec.ts` drives the OPFS store through the dev-only page `pages/dev/chunk-store.tsx`, which exposes `window.__chunkStore` and returns 404 in production builds. The config starts the signaling server with `tsx` and runs `next dev`. Vitest's `include` keeps `e2e/` out of `pnpm test`.

## Architecture

### Signaling protocol
The full wire format (signaling and DataChannel) is specified in `docs/specs/protocol.md`; update it whenever a message or the frame layout changes. `ClientMessage` / `ServerMessage` are declared once, in `signaling-server/src/protocol.ts` (types only, no imports). The client re-exports them from `client/lib/types.ts` via `export type … from '@signaling/protocol'` (tsconfig path → `../signaling-server/src/*`). It **must stay type-only**: the import is erased before bundling, so Turbopack never resolves a file outside `client/` (no `turbopack.root` needed), but `tsc`/`next build` do need `../signaling-server` present. The server (`relay.ts`) handles `CREATE_SESSION` / `JOIN_SESSION`, assigns each member a random `peerId` (reply `JOINED { peerId, peers, broadcastHolder }`, others get `PEER_JOINED`), and routes `OFFER` / `ANSWER` / `ICE_CANDIDATE` by their `to` field, replacing it with `from` (payloads are never read). It also runs a per-session broadcast lock (`BROADCAST_CLAIM` / `RELEASE` / `GRANTED` / `DENIED` / `STATE`), released if the holder disconnects. Heartbeat: server sends `PING` every 30s, `SignalingClient` auto-replies `PONG`; sockets that miss a round are terminated. On socket close every remaining member gets `PEER_LEFT { peerId }`.

`sessionManager.ts` keeps sessions in memory (`Map<peerId, WebSocket>`, up to `MAX_PEERS` = 8; 5-char codes from an alphabet without ambiguous chars like `0/O/1/I`). `CREATE_SESSION` does not make the creator a member, so a new session starts empty. An empty session is deleted after `SESSION_TTL_MS` (60 s); the timer starts at creation and when the last member leaves, and a join cancels it — the client flow depends on this grace period (see below). Both limits are in `config.ts` and env-overridable.

### Session lifecycle (non-obvious)
1. `pages/index.tsx` "Create" opens a temporary WebSocket, sends `CREATE_SESSION`, gets the code, **closes that socket**, and navigates to `/session/[code]?role=initiator`. The session survives with zero peers.
2. "Join" just navigates to `/session/[code]?role=answerer` without contacting the server.
3. `pages/session/[code].tsx` opens a fresh socket and **every member sends `JOIN_SESSION`**. The `?role=` query param is still in the URL but no longer affects connecting.
4. `PeerManager` (`lib/peerManager.ts`) builds a full mesh: the **newest member offers to every peer in `JOINED.peers`**; older members wait for the newcomer's `OFFER` (announced by `PEER_JOINED`). One `PeerConnection` per peer, created by a factory with a `sendSignal` callback that adds `to`. ICE candidates arriving before the offer are buffered. `PEER_LEFT` removes a peer; ICE `failed`/`closed` or a DataChannel close drops it without retry (listed as `failed`); `disconnected` is ignored. It emits `onPeerConnected` / `onPeerLeft` / `onChange` and computes each peer's verification code when its channel opens. No React, so it is unit-tested with fakes.

The session page is the orchestrator: it wires `SignalingClient` → `PeerManager` → `FileReceiver`/`sendFile` and drives UI via the peer list and `TransferState` (in `lib/types.ts`). Until mesh transfers (2.6), files go to and come from a **primary peer**: the first whose channel opened; messages from other peers are ignored, and if the primary leaves, in-flight transfers fail and the next connected peer takes over. `reactStrictMode` is disabled in `next.config.ts` — double-mounting the effect would open duplicate sockets/peer connections.

The signaling URL lives only in `client/lib/config.ts` (`SIGNALING_URL`): `NEXT_PUBLIC_SIGNALING_URL`, falling back to `ws://localhost:8081`. It is inlined at build time.

### WebRTC / transfer layer (`client/lib/`)
- `peerConnection.ts` — wraps `RTCPeerConnection` with Google STUN only (no TURN, so symmetric NATs will fail). Queues ICE candidates until the remote description is set. String DataChannel messages are JSON-parsed into control messages; binary is passed through as `ArrayBuffer`.
- `verification.ts` — connection verification code: `getFingerprints(pc)` reads the SHA-256 `a=fingerprint` lines from both SDPs, `verificationCode(local, remote)` sorts them, hashes with SHA-256 and maps 44 bits to 4 words from the bundled BIP-39 list (`wordlist.ts`). Computed locally per peer when its DataChannel opens; nothing is sent. Shown per peer by `components/PeerList.tsx` (peers labelled by `lib/peerName.ts`: an adjective-animal name hashed from the peerId); a "don't match" tap on any peer disables sending and offers Disconnect.
- `frame.ts` — protocol v2 binary frames: a 22-byte header (version `2`, frame type, 16-byte `transferId`, u32 BE `chunkIndex`) followed by the payload. `FrameType` holds every type: `CHUNK=1` (the only one the 1:1 path uses; `fileReceiver` drops the rest) and the swarm types 2–8. Pure `encodeFrame`/`decodeFrame` (throws `FrameError`), `newTransferId()` (32 hex chars).
- `fileSender.ts` — `sendFile({ dc, file, transferId, onProgress, signal })` sends a JSON `MANIFEST` (transferId/name/size/mimeType/chunkSize/chunkCount), then one frame per 64 KB `file.slice()` with backpressure (pause above 1 MB `bufferedAmount`, resume on `bufferedamountlow` at 256 KB; an abort also wakes it), then `FILE_END { transferId }`. The session page generates the `transferId` and holds the `AbortController`, so a `FILE_CANCEL` from the receiver aborts the send (or relabels it as declined/failed if it already finished).
- `fileReceiver.ts` — processes messages through a sequential async queue (ordering matters since writes are async). It validates v2: malformed `MANIFEST`s are ignored; undecodable frames or frames for another `transferId` are dropped; a frame at the wrong index or with the wrong length, or a `FILE_END` before all `chunkCount` frames, **fails** the transfer (data discarded, nothing saved). Declines and failures fire `onTransferCancelled`, which the session page turns into a `FILE_CANCEL { transferId, reason }` to the sender. Two write strategies:
  - **Native** (Chrome/Edge, `showSaveFilePicker`): on `MANIFEST` it emits `onIncomingFile`; the UI shows a Save button, and `acceptFile()` **must be called from a click handler** (user-gesture requirement). Chunks arriving before acceptance are buffered in `pendingChunks`. After the picker returns, the flush is queued as a task on the same sequential queue as incoming messages, so writes never interleave. `FILE_END` before acceptance sets `transferDone` so the flush finalizes. Cancelling the picker **declines** the file: `acceptFile()` resolves `false`, buffered data is dropped, the rest of that transfer is ignored, and the sender gets `FILE_CANCEL` with reason `declined`.
  - **Blob fallback** (Firefox/Safari, or if the picker fails with something other than a cancel): accumulates all chunks in memory and triggers an `<a download>` on `FILE_END`.
- `chunkStore/` — receiver-side storage for mesh broadcast. It isn't wired into transfers yet (2.6); `FileReceiver` still writes on its own. `ChunkStore` has async `put`/`get`/`export`/`abort` and sync `has`/`bitfield`/`isComplete`. `put` checks the index and exact length, but **not hashes** (callers check those first), and a duplicate is a no-op. `bitfield.ts` is packed MSB-first (chunk i = bit `0x80 >> (i%8)` of byte `i>>3`). `createChunkStore(meta)` tries OPFS and otherwise falls back to `MemoryChunkStore` (warns ≥500 MB, throws ≥2 GB).
  - **OPFS** (`opfs.ts` + `opfs.worker.ts`, RPC types in `opfsRpc.ts`): writes and reads go through a dedicated worker with a sync access handle, because `createWritable` data stays invisible until close. The file is `chunx-stores/<id>/data`, chunk i at `i*chunkSize`; the bitfield lives on the main thread. Each store holds Web Lock `chunx-store:<id>`, and `sweepStaleStores()` (run on every `create`) deletes directories whose lock is free, which covers crash leftovers without touching other tabs' stores.
  - `export({kind:'handle', handle} | {kind:'download'})` needs a complete store. The handle can be picked (from a click) any time beforehand. Export seals the file, writes a disk-backed `File` slice, then deletes the store; a download waits `downloadCleanupMs` (60 s) first. A failed handle export leaves the store sealed and retryable.
- `swarm/` — the mesh broadcast protocol. It is pure and synchronous, and not wired in yet (2.6).
  - `protocol.ts`: `encodeSwarmMessage`/`decodeSwarmMessage`. Every message except the JSON `MANIFEST` is a binary frame with the standard header, and the u32 field holds the index or the first index. `parseManifest` validates a manifest. `validateSwarmMessage` returns a drop reason: wrong `transferId`, out of range, wrong `PIECE` length, a bad `BITFIELD`, or `HASHES` not from the sender.
  - `verifier.ts`: `ChunkVerifier` checks each chunk against the broadcaster's SHA-256. The caller hashes with the async `sha256()` first. It returns `ok`/`corrupt`/`held`/`dropped`; unverified chunks are held until `addHashes` releases them.
  - `peerState.ts`: `RemotePeerState`, one per remote peer. It holds their bitfield, our outstanding requests with timestamps, their FIFO of requests to us, sliding-window throughput and a corrupt-chunk count. Throughput divides by the time elapsed (at least 250 ms) until a full window has passed. Time is always passed in as `now`.
  - `scheduler.ts`: `Scheduler` decides what a receiver requests.
    - It is event-driven: call `schedule(now, canVerify)` after every BITFIELD, HAVE, DONE, PIECE or REJECT, and after a peer is added or removed.
    - It owns the `RemotePeerState`s, so a peer's holdings change only through `applyBitfield`/`applyHave`/`applyDone`.
    - Rarest chunks go first, and the first 4 are picked at random. Each peer keeps 2–32 requests open, sized from its throughput. Receivers are asked before the broadcaster.
    - A non-broadcaster peer is asked only for chunks whose hash we hold.
    - A (peer, chunk) pair is never asked twice: the exceptions are `onDropped`, and REJECTs, which are cleared on `removePeer`.
    - Endgame duplicates requests, and `onReceived` returns the CANCELs.
  - `uploader.ts`: `Uploader` answers REQUESTs round-robin across peers, oldest first within each, and skips channels above `BUFFER_PAUSE_THRESHOLD`. In broadcaster seeding mode it REJECTs a chunk it has already sent until every chunk has gone out once.
  - `random.ts`: `createRng(seed)` (mulberry32). The scheduler takes a seeded RNG so runs are deterministic.
  - `sim/`: a test-only discrete-event simulator (`runSimulation`). It drives the real Scheduler and Uploader with a per-node uplink, downlink and latency model. It reports finish times, the sender's upload ratio, and invariant `violations`. Its tests are the 2.5 acceptance checks.
- `transferConstants.ts` — `CHUNK_SIZE` and the `bufferedAmount` pause/resume thresholds, shared by `fileSender.ts` and the swarm `Uploader`.

## Roadmap
Planned work (connection verification, mesh broadcast) is specced in `docs/roadmap/`. For roadmap tasks read `docs/roadmap/INDEX.md` first and follow its session protocol; don't read other roadmap docs unless the subphase lists them.

## Git workflow
`origin` is a fork of a friend's repo. Roadmap work happens on `feat/mesh-broadcast`; `main` stays a mirror of upstream. `README.md`, `CLAUDE.md` and `docs/` are **fork-only**: always commit them separately from code (`docs:` commits, never mixed with code changes) so they can be left out when the finished feature is merged upstream.
