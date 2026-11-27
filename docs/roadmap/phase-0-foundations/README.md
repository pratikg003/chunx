# Phase 0: Foundations

## Goal
Prepare the codebase for verification and mesh work without changing anything users see. That means one place for configuration, automated tests to catch regressions, and a wire protocol that tags each chunk with its index. Mesh transfers need that index because chunks can arrive out of order and from different peers.

## Where the code starts
- The signaling server address is written directly into the code, and it differs between files: `ws://localhost:8081` in `client/pages/index.tsx` and `ws://127.0.0.1:8081` in `client/pages/session/[code].tsx`.
- There are no tests in either package.
- Signaling message types are defined twice and kept in sync by hand: `client/lib/types.ts` and `signaling-server/src/types.ts`.
- On the DataChannel, the sender sends a JSON `FILE_START`, then raw 64 KB chunks with no header, then a JSON `FILE_END`. The receiver assumes chunks arrive in order (`client/lib/fileSender.ts`, `client/lib/fileReceiver.ts`).

## Decided design
- Tests: Vitest for unit tests in both packages, and Playwright for browser end-to-end tests in `client/`.
- The 1:1 end-to-end test is the regression check for every later subphase, so keep it passing.
- Protocol v2 gives every binary chunk a small header (version, transferId, chunkIndex), and `MANIFEST` replaces `FILE_START`. The exact byte layout is written down in `docs/specs/protocol.md`, which subphase 0.3 creates.

## Exit criteria
- `pnpm test` passes in both packages.
- `pnpm e2e` in `client/` transfers a file between two browser contexts, and the received file's SHA-256 matches the sent file's.
- The client uses protocol v2, the old raw-chunk path is gone, and `docs/specs/protocol.md` exists.

## Subphases
- 0.1 Config and unit-test harness
- 0.2 E2E smoke test
- 0.3 Protocol v2 and shared types
