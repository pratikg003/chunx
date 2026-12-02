# Chunx

Peer-to-peer file sharing in the browser: send a file of any size to one person, or broadcast it to a group of up to 8, without uploading it to a server.

## What It Does

Files go **directly** between browsers over WebRTC. The server only helps the browsers find each other; it never sees the file.

When you send to several people, they don't all download from you. As in BitTorrent, the receivers pass the pieces they already have on to each other, so the upload is shared across the group instead of all coming from the sender. If the sender leaves once every piece has reached someone in the group, the receivers still finish the file between themselves.

![image01](./ss/image01.png)
![image02](./ss/image02.png)

## How It Works

1. **Create a session**: open the site, click "Create session", and get a short code (like `AB3CDE`).
2. **Share the code**: send it through any chat app. Everyone who opens the site and enters the code joins the session, up to 8 people. Every member connects directly to every other member.
3. **Compare codes (optional)**: each connection shows a four-word code. If both people see the same words, nobody is intercepting that connection (see [Security](#security)).
4. **Pick a file**: any member drags a file onto the page or browses for one. Everyone else connected starts receiving it automatically and can decline. Only one broadcast runs at a time; the others see "Broadcast in progress" until it ends.
5. **Mesh transfer**: the file is split into 64 KB chunks. Receivers request the rarest chunks first, from the sender and from each other. The page shows each peer's progress, the group's total throughput, and the fewest copies of any chunk among the receivers: once that is at least 1, the group can finish without the sender.
6. **Save**: on Chrome/Edge a receiver clicks "Save as…" and picks where the file goes. Elsewhere it downloads automatically when complete. Received chunks are kept in the browser's private storage (OPFS) so they can be passed on to others, falling back to memory if OPFS isn't available.

## Security

- **Encrypted end to end.** WebRTC encrypts every connection with DTLS. The signaling server only relays connection setup messages; it can see who is in a session and when, but never the file, its name or its size.
- **Verification codes.** Each side's DTLS certificate fingerprint travels through the signaling server, so a compromised server could swap them and sit in the middle of a connection. To rule that out, each connection shows a four-word code (44 bits) made from both fingerprints. Different words on the two screens mean someone is in the middle: tapping "They don't match" closes that connection at once, so nothing more passes over it. Nothing extra is sent to compute the code. Comparing is optional, but worth doing for sensitive files or on an untrusted network.
- **Checked chunks.** In a broadcast, a receiver could alter the chunks it passes on. So the sender sends the SHA-256 of every chunk directly to every receiver, and each chunk is checked before it is stored or passed on. A bad chunk is thrown away and fetched again from someone else. A peer that sends 3 bad chunks is disconnected.
- **Limits.**
  - There is no TURN relay, so peers behind some networks (strict firewalls, symmetric NATs) can't connect to each other.
  - Anyone with the code can join a session. Codes are 6 characters (about a billion), and the server limits how many sessions each address can create and how many codes it can try.
  - Everyone connected receives a broadcast automatically, and sees the file's name and size.

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend UI | Next.js (Pages Router), React 19, TypeScript, Tailwind CSS v4, `lucide-react`, `motion` |
| Signaling server | Node.js + `ws` (WebSockets) |
| Peer-to-peer | WebRTC (`RTCPeerConnection` + `DataChannel`), a full mesh of up to 8 peers |
| Transfer | BitTorrent-style swarm: bitfields, rarest-first requests, endgame mode, per-chunk SHA-256 |
| Receiver storage | Origin Private File System (OPFS) through a worker, with an in-memory fallback |
| Saving | File System Access API (`showSaveFilePicker`, Chrome/Edge), or a download |
| Network traversal | Google STUN server (no TURN) |
| Tests | Vitest (unit tests, a swarm simulator), Playwright (end-to-end, several browsers in one session) |

## Folder Structure

```
chunx/
├── client/                          # Next.js frontend
│   ├── pages/
│   │   ├── index.tsx                # Home: create or join a session
│   │   ├── session/[code].tsx       # Session page: peers, codes, broadcasts
│   │   └── dev/chunk-store.tsx      # Dev-only page for the chunk store e2e test
│   ├── hooks/useSession.ts          # Wires signaling → peer mesh → broadcast session
│   ├── components/
│   │   ├── PeerList.tsx             # Peers, verification codes, per-peer progress
│   │   ├── BroadcastPanel.tsx       # File picker, progress, group stats, messages
│   │   ├── DropZone.tsx, Modal.tsx  # File picker and warning modal
│   │   └── ui/beams-background.tsx  # Animated background
│   ├── lib/
│   │   ├── signalingClient.ts       # WebSocket to the signaling server
│   │   ├── peerManager.ts           # Full mesh: one connection per peer
│   │   ├── peerConnection.ts        # RTCPeerConnection + DataChannel wrapper
│   │   ├── verification.ts          # Four-word code from both DTLS fingerprints
│   │   ├── frame.ts                 # Binary frame header
│   │   ├── chunkStore/              # Received chunks: OPFS (worker) or memory, export
│   │   └── swarm/                   # The broadcast: protocol, scheduler, uploader,
│   │                                #   send/receive runs, session, simulator (sim/)
│   └── e2e/                         # Playwright tests
│
├── signaling-server/                # Node.js signaling server (port 8081)
│   └── src/
│       ├── index.ts                 # HTTP + WebSocket server, heartbeat, /health
│       ├── protocol.ts              # Message types, shared with the client
│       ├── sessionManager.ts        # Sessions, codes, members, broadcast lock
│       └── relay.ts                 # Routes messages between members
│
└── docs/                            # Protocol spec and roadmap
```

The wire format (signaling and DataChannel messages) is specified in [`docs/specs/protocol.md`](docs/specs/protocol.md).

## Quick Start

**Signaling server**
```bash
cd signaling-server
pnpm dev                    # development
pnpm build && pnpm start    # production (port from PORT, default 8081)
```

**Frontend**
```bash
cd client
pnpm dev                    # development (port 3000)
pnpm build && pnpm start    # production
```

The client connects to `NEXT_PUBLIC_SIGNALING_URL` (default `ws://localhost:8081`), set at build time.

**Tests**
```bash
cd client
pnpm test                   # unit tests
pnpm exec playwright install chromium   # once
pnpm e2e                    # end-to-end tests (starts its own servers)
E2E_PROD=1 pnpm e2e         # same, against production builds
```
