# Phase 1: Connection verification

## Goal
Let users confirm that no one is sitting in the middle of their connection, by comparing a short code shown on both screens.

## Why there's no extra encryption layer
- WebRTC already encrypts every DataChannel end to end with DTLS. A server that only relays signaling can't read the data.
- The one gap: each peer's DTLS certificate fingerprint travels through the signaling server inside the offer and answer. A compromised server could swap the fingerprints and quietly decrypt and re-encrypt everything in between. A second encryption layer negotiated over that same connection would have the same weakness, so it adds nothing.
- What closes the gap is comparing a code made from **both** DTLS fingerprints. Each side hashes its own fingerprint and the other side's. If someone is in the middle, the two sides see different fingerprints and so get different codes.
- What stays visible to the server: who is in a session and when.
- Mesh broadcast has a separate concern, a receiver changing chunks it passes on. Phase 2 handles that with per-chunk hashes from the sender.

## Decided design
- The code is computed locally from the fingerprints. Nothing new is sent over the network.
- The code must carry **at least 40 bits**, for example 4 words from a 2048-word list (44 bits). A 6-digit code isn't enough: an attacker in the middle can choose its own certificate after seeing the other side's, and can generate a million certificates in seconds to find one that produces matching codes on both screens.
- Comparing the codes is optional. The UI explains when it's worth doing (a sensitive file, an untrusted network).

## Exit criteria
- Both peers see the same code.
- A test shows that changing either fingerprint changes the code.
- `pnpm e2e` passes.

## Subphases
- 1.1 Verification code from DTLS fingerprints
