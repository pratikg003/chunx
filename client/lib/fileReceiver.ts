import { decodeFrame, FrameType, isTransferId } from './frame'
import { CancelReason, ReceiveProgress } from './types'

// ============================================================================
// TYPES
// ============================================================================

export interface IncomingFileMeta {
  name: string
  size: number
  mimeType: string
  chunkCount: number
}

export interface TransferCancelled {
  transferId: string
  fileName: string
  reason: CancelReason
}

/**
 * Minimal interface for the FileSystemWritableFileStream returned by
 * FileSystemFileHandle.createWritable(). Avoids needing a global .d.ts
 * since the File System Access API types aren't in all TS lib versions.
 */
interface FSWritable {
  write(data: Uint8Array): Promise<void>
  close(): Promise<void>
  abort(reason?: unknown): Promise<void>
}

// The active write strategy — set once we know which path we're taking
type WriteStrategy =
  | { type: 'native'; writable: FSWritable }
  | { type: 'blob'; chunks: Uint8Array[]; mimeType: string }

/** The transfer described by the last valid MANIFEST. */
interface Transfer {
  transferId: string
  name: string
  size: number
  mimeType: string
  chunkSize: number
  chunkCount: number
  nextIndex: number // index of the next chunk we expect
  // declined: user cancelled the save picker; failed: protocol or write error.
  // Either way, the rest of this transfer's messages are dropped.
  status: 'active' | 'declined' | 'failed'
}

// ============================================================================
// FILE RECEIVER
//
// Protocol v2 (docs/specs/protocol.md): MANIFEST, then one binary frame per
// chunk, then FILE_END. Every frame carries the transferId and chunkIndex;
// a frame for the current transfer at an unexpected index or with the wrong
// length fails the transfer instead of corrupting the file.
//
// Two write strategies:
// 1. Native File System Access API (Chrome/Edge) — streams directly to disk.
//    Requires a user gesture to call showSaveFilePicker(), so MANIFEST
//    emits onIncomingFile. The session page shows a "Save" button; clicking
//    it calls acceptFile() which opens the picker.
//
// 2. Blob fallback (Firefox/Safari) — accumulates chunks in memory and
//    triggers a download via <a download> when FILE_END arrives.
//    No user gesture needed — auto-accepts immediately.
//
// Chunks that arrive before a strategy is established are buffered in
// pendingChunks and flushed once the strategy is ready.
// ============================================================================

export class FileReceiver {
  private transfer: Transfer | null = null
  private strategy: WriteStrategy | null = null
  private pendingChunks: Uint8Array[] = []
  private bytesReceived = 0
  private transferDone = false // FILE_END arrived before user accepted

  // Callbacks
  private onProgress: ((p: ReceiveProgress) => void) | null = null
  private onComplete: ((fileName: string) => void) | null = null
  private onIncomingFile: ((meta: IncomingFileMeta) => void) | null = null
  private onCancelled: ((c: TransferCancelled) => void) | null = null

  // Sequential task queue. Incoming messages and the post-accept flush both run
  // through it, so writes never overlap and always happen in arrival order.
  private taskQueue: Array<() => Promise<void>> = []
  private processing = false

  // ---------------------------------------------------------------------------
  // Public callback registration
  // ---------------------------------------------------------------------------

  onReceiveProgress(cb: (p: ReceiveProgress) => void) { this.onProgress = cb }
  onReceiveComplete(cb: (fileName: string) => void) { this.onComplete = cb }

  /**
   * Called when MANIFEST arrives and the native File System Access API is
   * available. The session page should show an accept prompt; clicking it
   * must call acceptFile() from within the click handler (user gesture).
   */
  onIncomingFileReceived(cb: (meta: IncomingFileMeta) => void) { this.onIncomingFile = cb }

  /**
   * Called when this side gives up on a transfer: the user declined the save
   * picker, or the transfer failed. The session page tells the sender with a
   * FILE_CANCEL message.
   */
  onTransferCancelled(cb: (c: TransferCancelled) => void) { this.onCancelled = cb }

  // ---------------------------------------------------------------------------
  // acceptFile — called from a click handler (user gesture context)
  // ---------------------------------------------------------------------------

  /**
   * Opens showSaveFilePicker, flushes buffered chunks, and continues writing
   * directly to disk. If the user cancels the picker the file is declined:
   * buffered and remaining chunks are discarded and this resolves to false.
   * Any other picker failure falls back to a blob download.
   */
  async acceptFile(): Promise<boolean> {
    const transferId = this.transfer?.transferId
    // The picker must be opened right away (user-gesture requirement), but
    // everything that touches receiver state is queued behind the messages
    // already in flight.
    let writable: FSWritable
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const handle = await (window as any).showSaveFilePicker({
        suggestedName: this.transfer?.name ?? 'incoming_file',
      })
      writable = await handle.createWritable()
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        // User pressed Cancel in the picker — decline the file, don't save it.
        return this.enqueue(async () => {
          if (!this.isActive(transferId)) return false
          console.log('[RECEIVER] Save cancelled, declining file:', this.transfer!.name)
          this.cancel('declined')
          return false
        })
      }

      // Picker unavailable or failed for another reason — fall back to blob
      console.warn('[RECEIVER] showSaveFilePicker failed, falling back to blob download', err)
      return this.enqueue(async () => {
        if (!this.isActive(transferId)) return false
        this.strategy = { type: 'blob', chunks: [...this.pendingChunks], mimeType: this.transfer!.mimeType }
        this.pendingChunks = []

        if (this.transferDone) {
          this.downloadBlob()
          this.onComplete?.(this.transfer!.name)
        }
        return true
      })
    }

    return this.enqueue(async () => {
      if (!this.isActive(transferId)) {
        // The transfer failed or was replaced while the picker was open.
        writable.abort().catch(() => {})
        return false
      }
      try {
        // Flush chunks that arrived while waiting for the user to click
        for (const chunk of this.pendingChunks) {
          await writable.write(chunk)
        }
        this.pendingChunks = []
        this.strategy = { type: 'native', writable }

        // If FILE_END already arrived, finalize now
        if (this.transferDone) {
          await writable.close()
          this.strategy = null
          this.onComplete?.(this.transfer!.name)
        }
        return true
      } catch (err) {
        console.error('[RECEIVER] Writing to the chosen file failed:', err)
        writable.abort().catch(() => {})
        this.strategy = null
        this.cancel('failed')
        return false
      }
    })
  }

  private isActive(transferId: string | undefined): boolean {
    return !!this.transfer && this.transfer.transferId === transferId && this.transfer.status === 'active'
  }

  /**
   * Give up on the current transfer: discard written and buffered data, drop
   * its remaining messages, and report it so the sender can be told.
   */
  private cancel(reason: CancelReason) {
    const t = this.transfer
    if (!t || t.status !== 'active') return
    if (this.strategy?.type === 'native') {
      this.strategy.writable.abort().catch(() => {})
    }
    t.status = reason
    this.strategy = null
    this.pendingChunks = []
    this.transferDone = false
    this.onCancelled?.({ transferId: t.transferId, fileName: t.name, reason })
  }

  private fail(why: string): false {
    console.error('[RECEIVER] Transfer failed:', why)
    this.cancel('failed')
    return false
  }

  // ---------------------------------------------------------------------------
  // Task queue — sequential processing
  // ---------------------------------------------------------------------------

  /**
   * Public API: enqueue a DataChannel message for processing. Resolves to
   * false if the message was rejected (malformed, foreign or unexpected).
   */
  handleMessage(data: unknown): Promise<boolean> {
    return this.enqueue(() => this._processMessage(data)).catch((err) => {
      console.error('[RECEIVER] Error processing message:', err)
      return false
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.taskQueue.push(() => task().then(resolve, reject))
      if (!this.processing) {
        this.processing = true
        void this.processQueue()
      }
    })
  }

  private async processQueue() {
    while (this.taskQueue.length > 0) {
      await this.taskQueue.shift()!()
    }
    this.processing = false
  }

  // ---------------------------------------------------------------------------
  // Core message handling
  // ---------------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async _processMessage(data: any): Promise<boolean> {
    // Control messages (JSON parsed by peerConnection.ts)
    if (data && data.type) {
      if (data.type === 'MANIFEST') return this.handleManifest(data)
      if (data.type === 'FILE_END') return this.handleFileEnd(data)
      return false
    }

    // Binary chunk frame
    if (data instanceof ArrayBuffer) {
      return this.handleFrame(data)
    }

    return false
  }

  // ---------------------------------------------------------------------------
  // MANIFEST
  // ---------------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async handleManifest(msg: any): Promise<boolean> {
    const valid =
      isTransferId(msg.transferId) &&
      typeof msg.name === 'string' &&
      Number.isSafeInteger(msg.size) && msg.size >= 0 &&
      Number.isSafeInteger(msg.chunkSize) && msg.chunkSize > 0 &&
      msg.chunkCount === Math.ceil(msg.size / msg.chunkSize)
    if (!valid) {
      console.warn('[RECEIVER] Ignoring malformed MANIFEST:', msg)
      return false
    }

    // A new transfer replaces any unfinished one.
    if (this.strategy?.type === 'native') {
      this.strategy.writable.abort().catch(() => {})
    }

    this.transfer = {
      transferId: msg.transferId,
      name: msg.name || 'incoming_file',
      size: msg.size,
      mimeType: typeof msg.mimeType === 'string' && msg.mimeType ? msg.mimeType : 'application/octet-stream',
      chunkSize: msg.chunkSize,
      chunkCount: msg.chunkCount,
      nextIndex: 0,
      status: 'active',
    }
    this.bytesReceived = 0
    this.pendingChunks = []
    this.strategy = null
    this.transferDone = false

    const t = this.transfer
    console.log('[RECEIVER] MANIFEST:', { ...t, nativeFS: this.supportsNativeFS() })

    if (this.supportsNativeFS()) {
      // Emit to UI — the user must click "Save" to provide a user gesture
      // for showSaveFilePicker(). Chunks will buffer until then.
      this.onIncomingFile?.({ name: t.name, size: t.size, mimeType: t.mimeType, chunkCount: t.chunkCount })
    } else {
      // No native FS support — auto-accept with blob accumulation
      console.log('[RECEIVER] Using blob fallback (no showSaveFilePicker)')
      this.strategy = { type: 'blob', chunks: [], mimeType: t.mimeType }
    }
    return true
  }

  // ---------------------------------------------------------------------------
  // Binary chunk frame
  // ---------------------------------------------------------------------------

  private async handleFrame(data: ArrayBuffer): Promise<boolean> {
    let frame
    try {
      frame = decodeFrame(data)
    } catch (err) {
      console.warn('[RECEIVER] Dropping malformed frame:', (err as Error).message)
      return false
    }
    if (frame.frameType !== FrameType.CHUNK) return false // swarm frames aren't for this path

    const t = this.transfer
    if (!t || frame.transferId !== t.transferId) {
      console.warn('[RECEIVER] Dropping frame for unknown transfer', frame.transferId)
      return false
    }
    if (t.status !== 'active') return true // rest of a declined/failed transfer

    if (frame.chunkIndex !== t.nextIndex) {
      return this.fail(`expected chunk ${t.nextIndex}, got ${frame.chunkIndex}`)
    }
    const expectedLength = Math.min(t.chunkSize, t.size - frame.chunkIndex * t.chunkSize)
    if (frame.chunkIndex >= t.chunkCount || frame.payload.byteLength !== expectedLength) {
      return this.fail(`chunk ${frame.chunkIndex} has ${frame.payload.byteLength} bytes, expected ${expectedLength}`)
    }

    const chunk = frame.payload
    t.nextIndex++
    this.bytesReceived += chunk.byteLength

    this.onProgress?.({
      bytesReceived: this.bytesReceived,
      totalBytes: t.size,
      percent: Math.round((this.bytesReceived / t.size) * 100),
      fileName: t.name,
    })

    if (this.strategy) {
      if (this.strategy.type === 'native') {
        // Write directly to disk. Awaiting is safe here — the native FS
        // API resolves promptly.
        try {
          await this.strategy.writable.write(chunk)
        } catch (err) {
          return this.fail(`write failed: ${err}`)
        }
      } else {
        // Blob path — accumulate in memory
        this.strategy.chunks.push(chunk)
      }
    } else {
      // No strategy yet — user hasn't clicked "Save" yet. Buffer in memory.
      this.pendingChunks.push(chunk)
    }
    return true
  }

  // ---------------------------------------------------------------------------
  // FILE_END
  // ---------------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async handleFileEnd(msg: any): Promise<boolean> {
    const t = this.transfer
    if (!t || msg.transferId !== t.transferId) {
      console.warn('[RECEIVER] Ignoring FILE_END for unknown transfer', msg.transferId)
      return false
    }
    if (t.status !== 'active') {
      console.log(`[RECEIVER] FILE_END for ${t.status} file, ignoring`)
      return true
    }
    if (t.nextIndex !== t.chunkCount) {
      return this.fail(`FILE_END after ${t.nextIndex} of ${t.chunkCount} chunks`)
    }

    console.log('[RECEIVER] FILE_END, bytes:', this.bytesReceived, '/', t.size)

    if (this.strategy) {
      if (this.strategy.type === 'native') {
        try {
          await this.strategy.writable.close()
        } catch (err) {
          return this.fail(`closing the file failed: ${err}`)
        }
        console.log('[RECEIVER] Native file saved')
        this.strategy = null
      } else {
        // Blob path — trigger browser download
        this.downloadBlob()
      }
      this.onComplete?.(t.name)
    } else {
      // FILE_END arrived before the user clicked "Save".
      // Mark as done — acceptFile() will finalize when called.
      console.log('[RECEIVER] FILE_END arrived before accept — waiting for user')
      this.transferDone = true
    }
    return true
  }

  // ---------------------------------------------------------------------------
  // Blob download (Firefox/Safari fallback)
  // ---------------------------------------------------------------------------

  private downloadBlob() {
    if (!this.strategy || this.strategy.type !== 'blob' || !this.transfer) return

    const blob = new Blob(this.strategy.chunks as BlobPart[], { type: this.strategy.mimeType })
    const url = URL.createObjectURL(blob)

    const a = document.createElement('a')
    a.href = url
    a.download = this.transfer.name
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)

    // Revoke after a delay to ensure the browser has started the download
    setTimeout(() => URL.revokeObjectURL(url), 10_000)

    console.log('[RECEIVER] Blob download triggered:', this.transfer.name)
    this.strategy = null
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private supportsNativeFS(): boolean {
    return typeof window !== 'undefined' && 'showSaveFilePicker' in window
  }

  abort() {
    console.warn('[RECEIVER] Abort called')
    if (this.strategy?.type === 'native') {
      this.strategy.writable.abort().catch(() => {})
    }
    this.transfer = null
    this.strategy = null
    this.pendingChunks = []
    this.transferDone = false
  }
}
