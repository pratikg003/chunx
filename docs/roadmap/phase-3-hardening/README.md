# Phase 3: Hardening

## Goal
Make the finished mesh broadcast safe to put in front of real users. A review after 2.8 found that the production build fails, that some files can't be saved, that a signaling blip silently breaks working connections, and that large parts of the app have never run outside `next dev` in Chromium. This phase fixes those problems in priority order. It adds no new features.

## Where things stood (review after 2.8)
- 223 client and 29 server unit tests pass, and lint is clean.
- `npx tsc --noEmit` fails in `client/lib/chunkStore/opfs.ts`, so `next build` fails too.
- The e2e tests had not been run by hand. They run only in Chromium and only against `next dev`, and they always remove the save picker.
- There is no CI and no deploy config.

## Decided design
- **Priority order.** Subphases are numbered from most to least urgent. 3.1 comes first because every later subphase needs a working build and a regression check that runs on its own.
- **No behaviour changes beyond the fix.** Each subphase fixes its findings and adds the test that would have caught them. Refactors that aren't needed for the fix belong in a later phase.
- **Wire changes are versioned in the spec.** 3.3, 3.4 and 3.7 may change signaling messages. Any change goes into `docs/specs/protocol.md` in the same subphase.
- **Production parity.** From 3.1 on, at least one e2e run per subphase goes against `next build && next start`, not just `next dev`.

## Exit criteria
- CI runs typecheck, lint, unit tests, a production build and the Chromium e2e suite on every push, and they pass.
- A receiver on Chrome/Edge can always save a finished file, even after every other peer has left.
- A signaling disconnect is shown to the user and recovered from, and it doesn't close healthy WebRTC links.
- A malformed MANIFEST or oversized signaling message can't freeze a tab or the server.
- A sender whose file becomes unreadable sees an error, and the receivers are told.
- A manual 1→3 broadcast of at least 1 GB passes on Chrome, Firefox and Safari, with downloads intact.
- The client and server can be deployed from the repo with documented env vars, over `wss://`.

## Subphases
- 3.1 Build fix and CI
- 3.2 Saving a finished file
- 3.3 Signaling resilience
- 3.4 Input limits and session access
- 3.5 Large files and sender failures
- 3.6 Deployment
- 3.7 TURN relay (optional)
- 3.8 Cross-browser pass and cleanup

3.2 to 3.5 depend only on 3.1, so they can be built in any order. 3.6 builds on 3.3 and 3.4, because the server's limits and reconnect behaviour must be settled before deploy. 3.7 needs 3.6 so the relay has a deployed home.
