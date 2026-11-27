// ============================================================================
// SIGNALING MESSAGES (over the signaling WebSocket)
// Declared once, in signaling-server/src/protocol.ts. This must stay a
// type-only re-export: it is erased before bundling, so Turbopack never has to
// resolve a file outside the client package.
// ============================================================================
export type { ClientMessage, ServerMessage } from '@signaling/protocol'


// ============================================================================
// DATA CHANNEL MESSAGES (over WebRTC P2P connection)
// JSON control messages exchanged directly between peers. File data travels
// as binary frames (see frame.ts). Wire format: docs/specs/protocol.md.
// ============================================================================
export type CancelReason = 'declined' | 'failed'

export type DataChannelControlMessage =
    | {
        // sender → receiver: describes the transfer that follows
        type: 'MANIFEST';
        transferId: string; // 32 hex chars (16 random bytes)
        name: string;
        size: number;
        mimeType: string;
        chunkSize: number;
        chunkCount: number;
    }
    | {
        // sender → receiver: all chunks of the transfer have been sent
        type: 'FILE_END';
        transferId: string;
    }
    | {
        // receiver → sender: stop sending, the receiver won't save this file
        type: 'FILE_CANCEL';
        transferId: string;
        reason: CancelReason;
    }

// ============================================================================
// TRANSFER STATE
// This drives the UI state in the session page
// ============================================================================
export type TransferState =
    | { phase: 'idle' }
    | { phase: 'incoming'; fileName: string; size: number }      // awaiting user accept (native FS)
    | { phase: 'sending'; fileName: string; progress: number }   // 0–1
    | { phase: 'receiving'; fileName: string; progress: number } // 0–1
    | { phase: 'done'; fileName: string; direction: 'sent' | 'received' }
    | { phase: 'failed'; fileName: string; direction: 'sent' | 'received'; reason: CancelReason }


// ============================================================================
// PROGRESS TYPES
// Used by fileSender and fileReceiver to report progress
// ============================================================================

export interface SendProgress {
    bytesSent: number
    totalBytes: number
    percent: number           // 0–100
    chunksTotal: number
    chunksSent: number
}

export interface ReceiveProgress {
    bytesReceived: number
    totalBytes: number
    percent: number
    fileName: string
}
