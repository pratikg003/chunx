# Roadmap index

The two features being added are connection verification (Phase 1) and mesh broadcast (Phase 2). Phase 0 prepares the codebase for both. Each subphase is built in its own session.

There is no separate encryption layer: WebRTC's DTLS already encrypts transfers end to end. The [Phase 1 README](phase-1-verification/README.md) explains why.

## Session protocol
1. Work on the subphase the user names. If none is named, take the first `todo` row whose dependencies are all `done`.
2. Read only these files: this index, that phase's `README.md`, the subphase file, and the docs listed under **Read first** in the subphase file.
3. Plan first. Plan against the current code, not against what the docs assume, and settle the **Open questions** with the user.
4. Build it, meet the acceptance criteria and run the verification steps.
5. Then:
   - Set the subphase's `Status` and add an **Outcome** section of at most 10 lines.
   - Update the row in the table below.
   - Update [`docs/specs/protocol.md`](../specs/protocol.md) if any wire format changed.
   - Don't commit unless the user asks.

## Rules
- Don't reread a completed subphase file unless a later subphase lists it under Read first.
- If what you build invalidates an assumption in a future subphase, add one line to that file's **Open questions**. Don't rewrite the file.
- Don't keep session logs in these docs. Git history holds that detail.
- Size limits: phase READMEs about 70 lines, subphase files about 60 lines (the Outcome section may add up to 10 more).

## Status
| ID | Subphase | Depends on | Status |
|---|---|---|---|
| 0.1 | [Config and unit-test harness](phase-0-foundations/0.1-config-and-unit-tests.md) | — | done |
| 0.2 | [E2E smoke test](phase-0-foundations/0.2-e2e-smoke-test.md) | 0.1 | done |
| 0.3 | [Protocol v2 and shared types](phase-0-foundations/0.3-protocol-v2.md) | 0.2 | done |
| 1.1 | [Verification code from DTLS fingerprints](phase-1-verification/1.1-verification-code.md) | 0.2 | done |
| 2.1 | [Multi-peer signaling server](phase-2-mesh/2.1-multi-peer-signaling.md) | 0.3 | done |
| 2.2 | [Mesh connection manager](phase-2-mesh/2.2-mesh-connections.md) | 1.1, 2.1 | done |
| 2.3 | [Chunk store](phase-2-mesh/2.3-chunk-store.md) | 0.3 | done |
| 2.4 | [Swarm wire protocol and peer state](phase-2-mesh/2.4-swarm-protocol.md) | 0.3 | done |
| 2.5 | [Scheduler and peer selection](phase-2-mesh/2.5-scheduler.md) | 2.4 | todo |
| 2.6 | [Broadcast integration](phase-2-mesh/2.6-broadcast-integration.md) | 2.2, 2.3, 2.5 | todo |
| 2.7 | [Churn and resilience](phase-2-mesh/2.7-churn-and-resilience.md) | 2.6 | todo |
| 2.8 | [Broadcast UX and README](phase-2-mesh/2.8-broadcast-ux.md) | 2.7 | todo |
