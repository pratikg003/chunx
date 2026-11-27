# Phase 2: Mesh broadcast

## Goal
Let one sender broadcast a file to several receivers at once. Receivers also pass the chunks they already have on to each other, as in BitTorrent, so the total upload is spread across the group instead of all coming from the sender.

## Decided design
- **Topology.** Every peer connects directly to every other peer, up to `MAX_PEERS` = 8 per session. The newest peer starts the connection to each existing peer; this rule avoids both sides sending an offer at the same moment. The signaling server only relays signaling messages to a specific peer ID.
- **Who sends.** Any member can start a broadcast, but only one runs at a time per session. The signaling server enforces this with a lock (it only sees metadata). The lock is released when the broadcast finishes, or automatically if the sender disconnects.
- **One code path.** A 1:1 transfer becomes a group of two. The old 1:1 transfer path is removed in 2.6.
- **Integrity.** DTLS protects each direct link, but a chunk passed on by another receiver could have been changed by that receiver. So the sender sends the SHA-256 of every chunk **directly** to every receiver; in a full mesh the sender is connected to all of them. Receivers accept hashes only from the sender, and check every chunk against its hash before storing it, announcing it or passing it on. A chunk that fails the check is dropped, requested again from another peer, and counted against the peer that sent it.
- **Verification codes** (Phase 1) are shown once per peer connection.
- **Chunks.** The 64 KB chunk size is unchanged, and chunk frames follow the protocol spec. A peer announces which chunks it holds with a `BITFIELD` (all of them, when it joins) and a `HAVE` (each new chunk).
- **Storage.** Receivers must be able to read back chunks they've already received, to send them on to others. A streaming file writer can't do that, so chunks go into a `ChunkStore`, with OPFS where available, and the user exports the file when the transfer is done (2.3).
- **Scheduling.** Request the rarest chunks first. While the sender is the only source, it sends out distinct chunks round-robin. An "endgame" mode applies near the end. Flow control reuses the thresholds in `client/lib/fileSender.ts`.
- **Testability.** The protocol, peer state and scheduler are pure modules with no WebRTC, tested by simulation in 2.5.

## Exit criteria
- One sender and three receivers (Playwright contexts) all finish, with hashes matching.
- Killing one receiver partway through doesn't stop the others.
- If the sender leaves after every chunk exists somewhere in the group, the receivers still finish.
- A receiver that changes the chunks it passes on is detected, and the other receivers still end up with the correct file.
- The sender's total upload is about 1–1.5× the file size for 3 receivers, as measured in simulation.

## Subphases
- 2.1 Multi-peer signaling server
- 2.2 Mesh connection manager
- 2.3 Chunk store
- 2.4 Swarm wire protocol and peer state
- 2.5 Scheduler and peer selection
- 2.6 Broadcast integration
- 2.7 Churn and resilience
- 2.8 Broadcast UX and README

Of these, 2.1, 2.3 and 2.4 depend only on Phase 0, so they can be built in parallel with Phase 1.
