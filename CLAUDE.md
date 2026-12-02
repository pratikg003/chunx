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
pnpm dev                    # runs src/index.ts via tsx
pnpm build && pnpm start    # tsc -> dist/, node dist
pnpm test                   # vitest run

# client/
pnpm dev                    # next dev (port 3000)
pnpm build && pnpm start
pnpm lint                   # eslint (next core-web-vitals + typescript configs)
npx tsc --noEmit            # typecheck
pnpm test                   # vitest run (happy-dom env, lib/**/*.test.ts)
pnpm e2e                    # Playwright: 1:1 transfer, 1→3 broadcast (also with a receiver or the sender leaving), 4-peer mesh, OPFS chunk store, full/unknown session messages, saving through the picker after the sender left, a signaling socket cut or server restart mid-broadcast, Create with the server down; starts its own servers (ports 8091/3100, signaling with `E2E_HOOKS=1`)
E2E_LARGE=1 pnpm e2e        # also runs the ~100 MB flow-control transfer
E2E_PROD=1 pnpm e2e         # same tests against production builds of both packages
pnpm exec playwright install chromium   # once, before the first e2e run
```

Unit tests (Vitest) sit next to the code as `*.test.ts`. Server tests call `sessionManager`/`relay` directly with fake sockets. Client tests use fake signaling/links for `PeerManager`, and for `BroadcastSession` an in-memory network: fake ordered channels (optionally delayed or tampering), a fake lock server, `MemoryChunkStore` and fake export handles. The server's `tsconfig.json` excludes `*.test.ts` from the build. The Playwright tests are the regression check for every roadmap subphase. In `client/e2e/transfer.spec.ts`, two Chromium contexts create and join a session, and one broadcasts a seeded random file to the other. `e2e/broadcast.spec.ts` does the same 1→3 and also checks that receivers traded chunks (via the `window.__broadcast` stats) and saw "broadcast in progress". `e2e/broadcast-churn.spec.ts` closes one receiver's page at 30%, or the sender's page once `stats.covered` reaches every chunk, and checks that the rest still get the file. `openSession()` in `e2e/helpers.ts` sets up the n-member mesh. Open the home page with `gotoHome()`, which waits for hydration: before it, clicks and typed text are lost. The config fails Google Fonts lookups at once, so a slow answer can't hold up `load`. Receivers are forced onto the download path (`removeSavePicker` in `e2e/helpers.ts`), and the tests compare SHA-256 hashes. The exception is `e2e/save-picker.spec.ts`: there `stubSavePicker` hashes what is written in the page (`window.__saved`), and the test checks that leaving with an unsaved file asks first (modal, browser Back, `beforeunload`). Session tests compare files with `sameBytes()`, because `toEqual` on megabyte arrays blocks the event loop for seconds. `e2e/signaling.spec.ts` cuts the sender's signaling socket through `routeSignaling()` (helpers, `context.routeWebSocket`), and restarts the server with `POST /__test/restart?downMs=N`. That route exists only with `E2E_HOOKS=1`: it forgets every session, terminates every socket and refuses new ones for N ms. `client/e2e/mesh.spec.ts` joins four contexts and checks that all 6 pairs connect with matching verification codes, and that the rest stay connected when one leaves. `client/e2e/chunk-store.spec.ts` drives the OPFS store through the dev-only page `pages/dev/chunk-store.tsx`, which exposes `window.__chunkStore` and returns 404 in normal production builds. The config starts the signaling server with `tsx` and runs `next dev`. With `E2E_PROD=1` it builds and starts both packages instead: the client goes to `.next-e2e` (`NEXT_DIST_DIR`), and `NEXT_PUBLIC_E2E_HOOKS=1` keeps `window.__broadcast` and `/dev/chunk-store`, which normal production builds drop. The hook checks are written out at each use because Turbopack doesn't fold a constant imported from another module. Vitest's `include` keeps `e2e/` out of `pnpm test`.

CI (`.github/workflows/ci.yml`) runs on every push: server tests and build, client typecheck, lint, tests and build, and the Chromium e2e suite with `E2E_PROD=1 E2E_LARGE=1`.

## Architecture

### Signaling protocol
The full wire format (signaling and DataChannel) is specified in `docs/specs/protocol.md`; update it whenever a message or the frame layout changes. `ClientMessage` / `ServerMessage` are declared once, in `signaling-server/src/protocol.ts` (types only, no imports). The client re-exports them from `client/lib/types.ts` via `export type … from '@signaling/protocol'` (tsconfig path → `../signaling-server/src/*`). It **must stay type-only**: the import is erased before bundling, so Turbopack never resolves a file outside `client/` (no `turbopack.root` needed), but `tsc`/`next build` do need `../signaling-server` present. The server (`relay.ts`) handles `CREATE_SESSION` / `JOIN_SESSION`, assigns each member a random `peerId` (reply `JOINED { peerId, resumeToken, peers, broadcastHolder }`, others get `PEER_JOINED`), and routes `OFFER` / `ANSWER` / `ICE_CANDIDATE` by their `to` field, replacing it with `from` (payloads are never read). It also runs a per-session broadcast lock (`BROADCAST_CLAIM` / `RELEASE` / `GRANTED` / `DENIED` / `STATE`), released when the holder leaves. Heartbeat: server sends `PING` every 30s, `SignalingClient` auto-replies `PONG`; sockets that miss a round are terminated.

**Leaving vs. dropping (3.3).**
- A socket closed with code 1000/1001 (client `close()`, page unload) leaves at once: the others get `PEER_LEFT { peerId }`.
- Any other close starts a `GRACE_MS` (15 s) grace period. The member keeps its peerId, place and lock, and messages to it are queued (`RESUME_QUEUE_MAX`). `JOINED` carries a `resumeToken`, and `RESUME_SESSION` rebinds a new socket (`RESUMED`, then the queue) or gets `RESUME_FAILED`. `PEER_LEFT` comes only when the grace period ends.
- After a server restart, `RESUME_SESSION` for an unknown code recreates the session. Old members can come back for `GRACE_MS`, the broadcaster takes the lock back with `holding: true`, and if nobody does, everyone gets `BROADCAST_STATE {null}` at the end of the window.

`sessionManager.ts` keeps sessions in memory (`Map<peerId, Member>`, a member's socket is null during its grace period; up to `MAX_PEERS` = 8, members in grace included; 5-char codes from an alphabet without ambiguous chars like `0/O/1/I`). `CREATE_SESSION` does not make the creator a member, so a new session starts empty. An empty session is deleted after `SESSION_TTL_MS` (60 s); the timer starts at creation and when the last member leaves, and a join cancels it — the client flow depends on this grace period (see below). The limits are in `config.ts` and env-overridable. All sends to members go through `sendToPeer`/`sendToOthers`/`sendToAll`, which queue for a member in grace.

### Session lifecycle (non-obvious)
1. `pages/index.tsx` "Create" opens a temporary, non-reconnecting WebSocket (gives up with an error after 5 s or on close), sends `CREATE_SESSION`, gets the code, **closes that socket**, and navigates to `/session/[code]?role=initiator`. The session survives with zero peers.
2. "Join" just navigates to `/session/[code]?role=answerer` without contacting the server.
3. `pages/session/[code].tsx` opens a fresh socket and **every member sends `JOIN_SESSION`** (via `SessionConnection`; later sockets send `RESUME_SESSION`). The `?role=` query param is still in the URL but no longer affects connecting.
4. `PeerManager` (`lib/peerManager.ts`) builds a full mesh: the **newest member offers to every peer in `JOINED.peers`**; older members wait for the newcomer's `OFFER` (announced by `PEER_JOINED`). One `PeerConnection` per peer, created by a factory with a `sendSignal` callback that adds `to`. ICE candidates arriving before the offer are buffered. `PEER_LEFT` removes a peer; ICE `failed`/`closed` or a DataChannel close drops it without retry (listed as `failed`); so does `drop(peerId, reason)`, which the broadcast uses on a peer that sent bad chunks. `disconnected` is ignored. Answering an offer is the one thing retried: if it fails before our `ANSWER` went out, a second connection answers the same offer, once (Chromium sometimes rejects `setLocalDescription` with "no identity available"). It emits `onPeerConnected` / `onPeerLeft` / `onChange` and computes each peer's verification code when its channel opens. No React, so it is unit-tested with fakes.

`lib/signalingClient.ts` reconnects with backoff (0.5 s doubling to 10 s, ±20% jitter), and also after 70 s of silence. It reports `status` and fires `onOpen` per socket, and closes with 1000 on `close()` and with 4000 when abandoning a socket. `send` returns false when not open. `lib/sessionConnection.ts` (`SessionConnection`, a `SignalingLike`) sends JOIN or RESUME on each open and holds an outbox until `JOINED`/`RESUMED`. Its status is `connecting`/`connected`/`reconnecting`/`unreachable` (after 10 s)/`lost` (`RESUME_FAILED`)/`closed`. `PeerManager` offers to `RESUMED.connect`. `BroadcastSession` fails a claim with no answer after `claimTimeoutMs` (10 s).

`hooks/useSession.ts` wires `SignalingClient` → `SessionConnection` → `PeerManager` → `BroadcastSession` (each open DataChannel is wrapped by `swarm/channel.ts` and added as a peer) and exposes the peer list, a throttled `BroadcastView` and the `connection` status. When `lost`, it rejoins as a new member: at once with no transfer, otherwise through `rejoin()`. `components/ConnectionBanner.tsx` shows the status and a Rejoin button, and the drop zone is disabled unless connected. The session page renders it with `PeerList` and `components/BroadcastPanel.tsx`. The panel shows whenever there is a transfer, even with nobody connected (only the drop zone needs a peer), so a file can be saved after everyone else has left. `lib/leaveWarning.ts` decides when leaving asks first. Back to Home and Disconnect then open a `Modal`, the browser Back button is caught with `router.beforePopState`, and closing the tab gets `beforeunload`. `reactStrictMode` is disabled in `next.config.ts` — double-mounting the effect would open duplicate sockets/peer connections.

The signaling URL lives only in `client/lib/config.ts` (`SIGNALING_URL`): `NEXT_PUBLIC_SIGNALING_URL`, falling back to `ws://localhost:8081`. It is inlined at build time.

### WebRTC / transfer layer (`client/lib/`)
- `peerConnection.ts` — wraps `RTCPeerConnection` with Google STUN only (no TURN, so symmetric NATs will fail). Queues ICE candidates until the remote description is set. String DataChannel messages are JSON-parsed into control messages; binary is passed through as `ArrayBuffer`.
- `verification.ts` — connection verification code: `getFingerprints(pc)` reads the SHA-256 `a=fingerprint` lines from both SDPs, `verificationCode(local, remote)` sorts them, hashes with SHA-256 and maps 44 bits to 4 words from the bundled BIP-39 list (`wordlist.ts`). Computed locally per peer when its DataChannel opens; nothing is sent. Shown per peer by `components/PeerList.tsx` (peers labelled by `lib/peerName.ts`: an adjective-animal name hashed from the peerId); a "don't match" tap on any peer disables sending and offers Disconnect.
- `frame.ts` — protocol v2 binary frames: a 22-byte header (version `2`, frame type, 16-byte `transferId`, u32 BE `chunkIndex`) followed by the payload. `FrameType` holds the swarm types 1–8 (`CHUNK=1` carries a PIECE). Pure `encodeFrame`/`decodeFrame` (throws `FrameError`), `newTransferId()` (32 hex chars).
- `chunkStore/` — receiver-side storage for a broadcast. `ChunkStore` has async `put`/`get`/`export`/`abort` and sync `has`/`bitfield`/`isComplete`. `put` checks the index and exact length, but **not hashes** (callers check those first), and a duplicate is a no-op. `bitfield.ts` is packed MSB-first (chunk i = bit `0x80 >> (i%8)` of byte `i>>3`). `createChunkStore(meta)` tries OPFS and otherwise falls back to `MemoryChunkStore` (warns ≥500 MB, throws ≥2 GB).
  - **OPFS** (`opfs.ts` + `opfs.worker.ts`, RPC types in `opfsRpc.ts`): writes and reads go through a dedicated worker with a sync access handle, because `createWritable` data stays invisible until close. The file is `chunx-stores/<id>/data`, chunk i at `i*chunkSize`; the bitfield lives on the main thread. Each store holds Web Lock `chunx-store:<id>`, and `sweepStaleStores()` (run on every `create`) deletes directories whose lock is free, which covers crash leftovers without touching other tabs' stores.
  - `export({kind:'handle', handle} | {kind:'download'})` needs a complete store. The handle can be picked (from a click) any time beforehand. Export seals the file and writes a disk-backed `File` slice. Reads issued while the first export seals it wait, then read the sealed `File`. The store **stays sealed and readable** (a finished receiver keeps serving) and can be exported again; `abort()` frees it, and after a download OPFS keeps the file until `downloadCleanupMs` (60 s) after the export.
- `swarm/` — the mesh broadcast. Flow in `docs/specs/protocol.md` §2.3. The protocol, verifier, peer state, scheduler and uploader are pure and synchronous; the runs and session around them do the async I/O.
  - `protocol.ts`: `encodeSwarmMessage`/`decodeSwarmMessage`. Every message except the JSON `MANIFEST` is a binary frame with the standard header, and the u32 field holds the index or the first index. `parseManifest` validates a manifest. `validateSwarmMessage` returns a drop reason: wrong `transferId`, out of range, wrong `PIECE` length, a bad `BITFIELD`, or `HASHES` not from the sender.
  - `verifier.ts`: `ChunkVerifier` checks each chunk against the broadcaster's SHA-256. The caller hashes with the async `sha256()` first. It returns `ok`/`corrupt`/`held`/`dropped`; unverified chunks are held until `addHashes` releases them.
  - `peerState.ts`: `RemotePeerState`, one per remote peer. It holds their bitfield, our outstanding requests with timestamps, their FIFO of requests to us, sliding-window throughput and a corrupt-chunk count. Throughput divides by the time elapsed (at least 250 ms) until a full window has passed. Time is always passed in as `now`.
  - `scheduler.ts`: `Scheduler` decides what a receiver requests.
    - It is event-driven: call `schedule(now, canVerify)` after every BITFIELD, HAVE, DONE, PIECE or REJECT, and after a peer is added or removed.
    - It owns the `RemotePeerState`s, so a peer's holdings change only through `applyBitfield`/`applyHave`/`applyDone`.
    - Rarest chunks go first, and the first 4 are picked at random. Each peer keeps 2–32 requests open, sized from its throughput. Receivers are asked before the broadcaster.
    - A non-broadcaster peer is asked only for chunks whose hash we hold.
    - A (peer, chunk) pair is asked at most once while open or answered. `onDropped` makes it askable again at once. A REJECT or a timeout makes it askable after `retryMs` (2 s), or at once on `removePeer`.
    - `expire(now)` (run on the receiver's tick) cancels requests older than `4 ×` the time that peer's open requests should take, clamped to 3–30 s (10 s with no recent data), and halves the peer's pipeline cap; each delivered chunk adds one back.
    - `onCorrupt` returns true at `maxCorrupt` (3): the caller drops the peer. `unrecoverable(canVerify)` counts missing chunks that no connected peer can supply verifiably.
    - Endgame duplicates requests, and `onReceived` returns the CANCELs.
    - All limits are in `SchedulerTuning` / `SCHEDULER_DEFAULTS`. A run's tick and settle times are in `RunTuning` (`runHost.ts`), which tests shrink.
  - `uploader.ts`: `Uploader` answers REQUESTs round-robin across peers, oldest first within each, and skips channels above `BUFFER_PAUSE_THRESHOLD`. In broadcaster seeding mode it REJECTs a chunk it has already sent until every chunk has gone out once.
  - `session.ts`: `BroadcastSession`, the per-member coordinator, with no React. It tracks the lock (`handleSignal`), routes DataChannel messages to the active run, buffers frames of a not-yet-known transfer (replayed on its MANIFEST), and emits a `BroadcastView` plus `stats`. One broadcast at a time; everyone connected receives it automatically, including peers whose channel opens mid-broadcast. Store factory, `sha256`, clock, RNG, timer (`every`), `dropPeer` and `tuning` are injectable. `destroy()` deliberately doesn't release the lock: the server does when the socket closes, after `PEER_LEFT`, so receivers can tell "sender left" from "broadcast finished".
  - `sendRun.ts`: the broadcaster. Receivers are the peers connected when the lock was granted, plus late joiners (`addReceiver`: MANIFEST, BITFIELD and every HASHES frame sent so far). Each gets MANIFEST + full BITFIELD. A seeding `Uploader` answers requests, and HASHES are computed per 64-chunk run (`HASH_RUN`) before that run's first chunk goes out. `stats.covered` counts chunks some receiver holds. When everyone is DONE/LEAVE/gone it releases the lock; cancel sends `LEAVE`.
  - `receiveRun.ts`: a receiver. Store, `ChunkVerifier`, `Scheduler` and `Uploader`.
    - A peer joins its swarm on that peer's BITFIELD; we answer with ours if it may have missed HAVEs. We also send ours to peers whose channel opens later (`peerConnected`).
    - Each PIECE is hashed and checked before `put`/HAVE; corrupt ones are re-requested, and after 3 the peer is dropped via `host.dropPeer`.
    - A tick (`tickMs`) runs the scheduler's timeouts.
    - On completion it sends DONE and exports (auto-download, or a picked handle). It serves until the broadcast ends, then releases the store once exported.
    - LEAVE from the sender ends the run (cancel), but the sender's channel closing makes it `orphaned`. It then ignores the lock, ends once it and every swarm peer are complete, and gives up (LEAVE plus an error) if a chunk has been unrecoverable for `settleMs`. Late joiners are turned away, and a new MANIFEST gets `LEAVE` back.
    - `decline()` and storage failures send `LEAVE`.
  - `pieceServer.ts`: serves a run's REQUESTs through its `Uploader`, counting async reads against `bufferedAmount`. `channel.ts`: the `SwarmChannel` interface and the `RTCDataChannel` adapter (sets `bufferedAmountLowThreshold`).
  - `random.ts`: `createRng(seed)` (mulberry32). The scheduler takes a seeded RNG so runs are deterministic.
  - `sim/`: a test-only discrete-event simulator (`runSimulation`). It drives the real Scheduler and Uploader with a per-node uplink, downlink and latency model. It reports finish times, the sender's upload ratio, and invariant `violations`. Churn `events` cover leaving (by time, progress or `'covered'`), late joins and stalls; `tamper` marks nodes whose chunks are corrupt. Receivers mirror ReceiveRun's tick, drop and give-up rules. Its tests are the 2.5 and 2.7 acceptance checks.
- `transferConstants.ts` — `CHUNK_SIZE` and the `bufferedAmount` pause/resume thresholds, shared by the swarm `Uploader`/`PieceServer` and `swarm/channel.ts`.

## Roadmap
Planned work (connection verification, mesh broadcast, then Phase 3 hardening) is specced in `docs/roadmap/`. For roadmap tasks read `docs/roadmap/INDEX.md` first and follow its session protocol; don't read other roadmap docs unless the subphase lists them.

## Git workflow
`origin` is a fork of a friend's repo. Roadmap work happens on `feat/mesh-broadcast`; `main` stays a mirror of upstream. `README.md`, `CLAUDE.md`, `docs/` and `.github/` are **fork-only**: always commit them separately from code (`docs:` or `ci:` commits, never mixed with code changes) so they can be left out when the finished feature is merged upstream.
