import { encodeFrame } from "./frame";
import { DataChannelControlMessage, SendProgress } from "./types";

export const CHUNK_SIZE = 64 * 1024 // 64Kb payload per chunk (each frame adds a 22-byte header)
const BUFFER_PAUSE_THRESHOLD = 1 * 1024 * 1024; // pause when buffer > 1Mb
const BUFFER_RESUME_THRESHOLD = 256 * 1024; // resume when buffer < 256Kb

// ============================================================================
// HELPER: WAIT FOR BUFFER TO DRAIN
// ============================================================================

/**
 * Wait for the DataChannel buffer to drain below the resume threshold
 * 
 * THE PROBLEM (Backpressure):
 * If you send chunks too fast, the DataChannel's internal buffer fills up.
 * This causes:
 * - Memory usage to spike
 * - Connection to slow down or crash
 * - Browser tab to become unresponsive
 * 
 * THE SOLUTION:
 * - Monitor bufferedAmount (bytes waiting to be sent)
 * - Pause when buffer exceeds pause threshold
 * - Wait for bufferedamountlow event before continuing
 *
 * Also settles when `signal` aborts, so a cancel isn't stuck behind a full buffer.
 */

function waitForBufferDrain(dc: RTCDataChannel, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        dc.bufferedAmountLowThreshold = BUFFER_RESUME_THRESHOLD

        const done = () => {
            dc.onbufferedamountlow = null;
            signal?.removeEventListener('abort', done);
            resolve();
        }
        dc.onbufferedamountlow = done;
        signal?.addEventListener('abort', done, { once: true });
    })
}

/**
 * Send a file over the DataChannel: a MANIFEST, one binary frame per chunk
 * (with backpressure control), then FILE_END. See docs/specs/protocol.md.
 * 
 * @param dc - The WebRTC DataChannel (must be open)
 * @param file - The File object from file input or drag-drop
 * @param transferId - ID for this transfer (from newTransferId()); the receiver's FILE_CANCEL refers to it
 * @param onProgress - Callback called after each chunk is sent
 * @param signal - Optional AbortSignal to cancel mid-transfer
 */

export async function sendFile({
    dc,
    file,
    transferId,
    onProgress,
    signal
}: {
    dc: RTCDataChannel,
    file: File,
    transferId: string,
    onProgress: (p: SendProgress) => void,
    signal?: AbortSignal
}): Promise<void> {
    const chunkCount = Math.ceil(file.size / CHUNK_SIZE);
    let offset = 0;
    let chunksSent = 0;

    // STEP 1: SEND MANIFEST
    const manifest: DataChannelControlMessage = {
        type: 'MANIFEST',
        transferId,
        name: file.name,
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
        chunkSize: CHUNK_SIZE,
        chunkCount,
    };
    console.log('[SENDER] MANIFEST:', manifest);
    dc.send(JSON.stringify(manifest));

    // STEP 2: SEND CHUNK FRAMES ONE BY ONE WITH BACKPRESSURE

    while (offset < file.size) {
        if (signal?.aborted) {
            throw new DOMException('Transfer aborted', 'AbortError');
        }

        if (dc.bufferedAmount > BUFFER_PAUSE_THRESHOLD) {
            await waitForBufferDrain(dc, signal);
            continue; // re-check abort before sending
        }

        const end = Math.min(offset + CHUNK_SIZE, file.size);
        const payload = await file.slice(offset, end).arrayBuffer();

        console.log(`[SENDER] Sending chunk ${chunksSent + 1}/${chunkCount}, ${payload.byteLength} bytes`);
        dc.send(encodeFrame({ transferId, chunkIndex: chunksSent, payload }));

        offset = end;
        chunksSent++;

        onProgress({
            bytesSent: offset,
            totalBytes: file.size,
            percent: Math.round((offset / file.size) * 100),
            chunksTotal: chunkCount,
            chunksSent,
        });
    }

    // STEP 3: SIGNAL END OF FILE
    console.log('[SENDER] FILE_END, total bytes sent:', offset);

    const fileEndMessage: DataChannelControlMessage = { type: 'FILE_END', transferId };
    dc.send(JSON.stringify(fileEndMessage));
}
