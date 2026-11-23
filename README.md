# Chunx
 
A simple peer-to-peer file sharing app for sending large files directly between two browsers.
 
> Co-built with [Priyanku Gogoi](https://github.com/ppriyankuu) ([original repo](https://github.com/ppriyankuu/chunx)). See [My contributions](#my-contributions) for the parts I built.
 
## What It Does
 
Chunx lets two users share files of any size, even multiple gigabytes, without uploading them to a server. The file goes **directly** from one computer to the other using WebRTC. The server only helps the two users find each other and never sees the file.
 
![image01](./ss/image01.png)
![image02](./ss/image02.png)
 
## How It Works
 
1. **Create a session.** One user opens the site, clicks "Create Session" and gets a short code (like `AB12C`).
2. **Share the code.** The sender gives the code to a friend through any chat or messaging app.
3. **Join the session.** The friend opens the same site, enters the code and clicks "Join Session".
4. **Pick a file.** The sender selects or drags a file onto the page.
5. **Direct transfer.** The file is split into 64 KB chunks and sent peer-to-peer over a WebRTC data channel. The sender watches the channel's `bufferedAmount` and pauses when the buffer fills (backpressure), so it never floods memory.
6. **Write to disk.** On Chrome and Edge, the receiver streams each chunk straight to disk through the File System Access API, so memory stays low even for very large files. Firefox and Safari fall back to assembling the file in memory and downloading it at the end.
## Tech Stack
 
| Layer | Technology |
|---|---|
| Frontend UI | Next.js (Pages Router) + TypeScript + TailwindCSS |
| Signaling Server | Node.js + `ws` (WebSockets) |
| Peer-to-Peer | WebRTC (`RTCPeerConnection` + `DataChannel`) |
| File reading (sender) | Browser File API (`file.slice()`) |
| File writing (receiver) | File System Access API (`showSaveFilePicker`), with a Blob fallback |
| Network traversal | Google STUN server (no TURN) |
 
## Folder Structure
 
```
chunx/
├── client/                       # Next.js frontend
│   ├── lib/
│   │   ├── signalingClient.ts    # WebSocket wrapper for signaling
│   │   ├── peerConnection.ts     # WebRTC peer connection wrapper
│   │   ├── fileSender.ts         # Reads file in chunks, sends with backpressure control
│   │   └── fileReceiver.ts       # Receives chunks, streams to disk (or Blob fallback)
│   ├── components/
│   │   ├── DropZone.tsx          # Drag-and-drop / click-to-browse file picker
│   │   ├── ProgressBar.tsx       # Progress bar display
│   │   ├── Modal.tsx             # Warning modal for multiple file drops
│   │   └── ui/beams-background.tsx
│   └── pages/
│       ├── _app.tsx              # App wrapper
│       ├── index.tsx             # Home page (create / join session)
│       └── session/[code].tsx    # Session page (WebRTC + file transfer)
│
└── signaling-server/             # Node.js signaling server (port 8081)
    └── src/
        ├── index.ts              # HTTP + WebSocket server with heartbeat
        ├── types.ts              # Message types + send() helper
        ├── sessionManager.ts     # Session creation, code generation, peer lookup
        └── relay.ts              # Routes signaling messages between peers
```
 
## My contributions
 
- **Signaling client and WebRTC connection** (`signalingClient.ts`, `peerConnection.ts`): the WebSocket wrapper that exchanges offers, answers and ICE candidates, and the `RTCPeerConnection` wrapper that opens the data channel.
- **File receiving** (`fileReceiver.ts`): reassembling incoming chunks and writing them out, plus the drag-and-drop picker (`DropZone.tsx`) and transfer progress bar (`ProgressBar.tsx`).
- **Session page** (`session/[code].tsx`): wiring signaling, the peer connection and the transfer flow together.
- **Home page and UI redesign**: the create/join flow and the full interface revamp.
## Quick Start
 
**Signaling Server**
```bash
cd signaling-server
pnpm dev          # development
pnpm build && pnpm start   # production
```
 
**Frontend**
```bash
cd client
pnpm dev          # development
pnpm build && pnpm start   # production
```
 
