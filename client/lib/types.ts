// ============================================================================
// SIGNALING MESSAGES (over the signaling WebSocket)
// Declared once, in signaling-server/src/protocol.ts. This must stay a
// type-only re-export: it is erased before bundling, so Turbopack never has to
// resolve a file outside the client package.
// ============================================================================
export type { ClientMessage, ServerMessage } from '@signaling/protocol'


// ============================================================================
// DATA CHANNEL MESSAGES (over WebRTC P2P connection)
// JSON control messages exchanged directly between peers. Everything else in
// a broadcast is a binary frame (frame.ts, swarm/protocol.ts). Wire format:
// docs/specs/protocol.md.
// ============================================================================
/** Why a broadcaster sent LEAVE: its copy of the file can't be read any more. */
export type LeaveReason = 'file-unreadable'

export type DataChannelControlMessage =
    | {
        // broadcaster → each receiver: the file being broadcast
        type: 'MANIFEST';
        transferId: string; // 32 hex chars (16 random bytes)
        name: string;
        size: number;
        mimeType: string;
        chunkSize: number;
        chunkCount: number;
    }
    | {
        // receiver → every peer: I'm out of this transfer (declined, or storage failed)
        // broadcaster → each receiver: the broadcast is over (cancelled, or failed)
        type: 'LEAVE';
        transferId: string;
        // broadcaster only, optional: why it stopped. Receivers ignore values they don't know.
        reason?: LeaveReason;
    }
