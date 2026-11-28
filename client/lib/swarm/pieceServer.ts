// ============================================================================
// PIECE SERVER
//
// Answers other peers' REQUESTs for one transfer, in the order the Uploader
// chooses. Reading a chunk is async (a File slice or the ChunkStore), so each
// read's bytes count against that peer's channel until they are sent: the
// Uploader sees bufferedAmount + bytes being read, and its pause threshold
// still holds while reads are in flight.
//
// Call pump() when anything may let more go out: after a REQUEST, and on the
// channel's bufferedamountlow. A finished send pumps by itself.
// ============================================================================

import { expectedChunkLength, type ChunkStoreMeta } from '../chunkStore/types'
import type { SwarmChannel } from './channel'
import { encodeSwarmMessage } from './protocol'
import type { Uploader } from './uploader'

export interface PieceServerOptions {
  transferId: string
  meta: ChunkStoreMeta
  uploader: Uploader
  channel: (peerId: string) => SwarmChannel | undefined
  /** The chunk's bytes. For the broadcaster this also sends its HASHES first. */
  read: (index: number) => Promise<Uint8Array>
  onSent?: (peerId: string, index: number, bytes: number) => void
  onReject?: (peerId: string, index: number) => void
}

export class PieceServer {
  private readonly reading = new Map<string, number>()
  private stopped = false

  constructor(private readonly o: PieceServerOptions) {}

  onRequest(from: string, index: number) {
    if (this.stopped) return
    if (this.o.uploader.onRequest(from, index) === 'reject') this.reject(from, index)
    this.pump()
  }

  onCancel(from: string, index: number) {
    this.o.uploader.onCancel(from, index)
  }

  /** Sends whatever the Uploader allows now. */
  pump() {
    const { uploader, channel } = this.o
    while (!this.stopped) {
      const action = uploader.next((peerId) => (channel(peerId)?.bufferedAmount ?? Infinity) + (this.reading.get(peerId) ?? 0))
      if (!action) return
      const { peerId, index } = action
      if (action.type === 'REJECT') {
        this.reject(peerId, index)
        continue
      }
      const length = expectedChunkLength(this.o.meta, index)
      this.reading.set(peerId, (this.reading.get(peerId) ?? 0) + length)
      this.o
        .read(index)
        .then((payload) => {
          if (this.stopped) return
          const ch = channel(peerId)
          if (!ch) return
          ch.sendFrame(encodeSwarmMessage({ type: 'PIECE', transferId: this.o.transferId, index, payload }))
          this.o.onSent?.(peerId, index, payload.byteLength)
        })
        .catch((err) => {
          if (this.stopped) return
          console.warn(`[SWARM] Could not read chunk ${index} for ${peerId}:`, err)
          this.reject(peerId, index)
        })
        .finally(() => {
          const left = (this.reading.get(peerId) ?? length) - length
          if (left > 0) this.reading.set(peerId, left)
          else this.reading.delete(peerId)
          this.pump()
        })
    }
  }

  /** Stop answering. Reads in flight are discarded. */
  stop() {
    this.stopped = true
  }

  private reject(peerId: string, index: number) {
    this.o.channel(peerId)?.sendFrame(encodeSwarmMessage({ type: 'REJECT', transferId: this.o.transferId, index }))
    this.o.onReject?.(peerId, index)
  }
}
