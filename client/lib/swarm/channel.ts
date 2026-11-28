// ============================================================================
// SWARM CHANNEL
//
// The parts of one peer's DataChannel a broadcast uses: send a binary frame
// or a JSON control message, read bufferedAmount, and hear when it drains.
// BroadcastSession only sees this interface, so tests can use fakes.
// ============================================================================

import { BUFFER_RESUME_THRESHOLD } from '../transferConstants'
import type { DataChannelControlMessage } from '../types'

export interface SwarmChannel {
  sendFrame(frame: ArrayBuffer): void
  sendControl(msg: DataChannelControlMessage): void
  readonly bufferedAmount: number
  /** bufferedAmount fell below BUFFER_RESUME_THRESHOLD. Returns an unsubscribe. */
  onDrain(cb: () => void): () => void
}

/** Wraps an RTCDataChannel. Sends on a channel that isn't open are dropped. */
export function fromDataChannel(dc: RTCDataChannel): SwarmChannel {
  dc.bufferedAmountLowThreshold = BUFFER_RESUME_THRESHOLD
  const send = (data: ArrayBuffer | string) => {
    if (dc.readyState !== 'open') return
    try {
      dc.send(data as ArrayBuffer)
    } catch (err) {
      // Closing under us; the PeerManager reports the channel as gone.
      console.warn('[SWARM] DataChannel send failed:', err)
    }
  }
  return {
    sendFrame: (frame) => send(frame),
    sendControl: (msg) => send(JSON.stringify(msg)),
    get bufferedAmount() {
      return dc.bufferedAmount
    },
    onDrain(cb) {
      dc.addEventListener('bufferedamountlow', cb)
      return () => dc.removeEventListener('bufferedamountlow', cb)
    },
  }
}
