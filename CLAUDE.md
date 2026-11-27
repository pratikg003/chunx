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
pnpm e2e                    # Playwright 1:1 transfer test; starts its own servers (ports 8091/3100)
E2E_LARGE=1 pnpm e2e        # also runs the ~100 MB flow-control transfer
pnpm exec playwright install chromium   # once, before the first e2e run
```

Unit tests (Vitest) sit next to the code as `*.test.ts`. Server tests call `sessionManager`/`relay` directly with fake sockets; client tests use a fake `RTCDataChannel` and a stubbed `showSaveFilePicker`. The server's `tsconfig.json` excludes `*.test.ts` from the build. The Playwright test (`client/e2e/transfer.spec.ts`) is the regression check for every roadmap subphase: two Chromium contexts create and join a session, and one sends a seeded random file to the other. The receiver is forced onto the blob-download path, and the test compares SHA-256 hashes. The config starts the signaling server with `tsx` and runs `next dev`. Vitest's `include` keeps `e2e/` out of `pnpm test`.

## Architecture

### Signaling protocol
Message types are defined **twice** and must be kept in sync by hand: `signaling-server/src/types.ts` and `client/lib/types.ts` (`ClientMessage` / `ServerMessage`). The server (`relay.ts`) handles `CREATE_SESSION` / `JOIN_SESSION` and blindly forwards `OFFER` / `ANSWER` / `ICE_CANDIDATE` to the other peer. Heartbeat: server sends `PING` every 30s, `SignalingClient` auto-replies `PONG`; sockets that miss a round are terminated. On socket close the remaining peer gets `PEER_DISCONNECTED`.

`sessionManager.ts` keeps sessions in memory (max 2 peers, 5-char codes from an alphabet without ambiguous chars like `0/O/1/I`). Sessions are never deleted when they empty out — the client flow depends on this (see below).

### Session lifecycle (non-obvious)
1. `pages/index.tsx` "Create" opens a temporary WebSocket, sends `CREATE_SESSION`, gets the code, **closes that socket**, and navigates to `/session/[code]?role=initiator`. The session survives with zero peers.
2. "Join" just navigates to `/session/[code]?role=answerer` without contacting the server.
3. `pages/session/[code].tsx` opens a fresh socket and **both roles send `JOIN_SESSION`**. Role comes from the `?role=` query param.
4. When the answerer joins, the initiator gets `PEER_JOINED` and calls `peer.startHandshake()` (creates the DataChannel + offer). The answerer receives the channel via `ondatachannel`.

The session page is the orchestrator: it wires `SignalingClient` → `PeerConnection` → `FileReceiver`/`sendFile` and drives UI via `SessionPhase` and `TransferState` (in `lib/types.ts`). `reactStrictMode` is disabled in `next.config.ts` — double-mounting the effect would open duplicate sockets/peer connections.

The signaling URL lives only in `client/lib/config.ts` (`SIGNALING_URL`): `NEXT_PUBLIC_SIGNALING_URL`, falling back to `ws://localhost:8081`. It is inlined at build time.

### WebRTC / transfer layer (`client/lib/`)
- `peerConnection.ts` — wraps `RTCPeerConnection` with Google STUN only (no TURN, so symmetric NATs will fail). Queues ICE candidates until the remote description is set. String DataChannel messages are JSON-parsed into control messages; binary is passed through as `ArrayBuffer`.
- `fileSender.ts` — sends a JSON `FILE_START` (name/size/mimeType/totalChunks), then 64 KB `file.slice()` chunks with backpressure (pause above 1 MB `bufferedAmount`, resume on `bufferedamountlow` at 256 KB), then `FILE_END`.
- `fileReceiver.ts` — processes messages through a sequential async queue (ordering matters since writes are async). Two write strategies:
  - **Native** (Chrome/Edge, `showSaveFilePicker`): on `FILE_START` it emits `onIncomingFile`; the UI shows a Save button, and `acceptFile()` **must be called from a click handler** (user-gesture requirement). Chunks arriving before acceptance are buffered in `pendingChunks`. After the picker returns, the flush is queued as a task on the same sequential queue as incoming messages, so writes never interleave. `FILE_END` before acceptance sets `transferDone` so the flush finalizes. Cancelling the picker **declines** the file: `acceptFile()` resolves `false`, buffered data is dropped, and the rest of that file is ignored until the next `FILE_START`. The sender is not notified.
  - **Blob fallback** (Firefox/Safari, or if the picker fails with something other than a cancel): accumulates all chunks in memory and triggers an `<a download>` on `FILE_END`.

## Roadmap
Planned work (connection verification, mesh broadcast) is specced in `docs/roadmap/`. For roadmap tasks read `docs/roadmap/INDEX.md` first and follow its session protocol; don't read other roadmap docs unless the subphase lists them.

## Git workflow
`origin` is a fork of a friend's repo. Roadmap work happens on `feat/mesh-broadcast`; `main` stays a mirror of upstream. `README.md`, `CLAUDE.md` and `docs/` are **fork-only**: always commit them separately from code (`docs:` commits, never mixed with code changes) so they can be left out when the finished feature is merged upstream.
