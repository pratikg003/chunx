import type { ChunkStore, ChunkStoreMeta } from '../chunkStore/types'
import type { SwarmChannel } from './channel'

/** Counters for one broadcast, as seen by one member. */
export interface BroadcastStats {
  transferId: string
  /** peerId of the broadcaster. */
  senderId: string
  /** PIECEs we sent, per peer. */
  piecesSent: Record<string, number>
  /** Verified PIECEs we stored, per peer they came from. */
  piecesReceived: Record<string, number>
  /** PIECE payload bytes we sent. */
  bytesSent: number
  /** PIECEs that failed their hash check. */
  corrupt: number
  /** REJECTs we sent. */
  rejectsSent: number
}

export function newStats(transferId: string, senderId: string): BroadcastStats {
  return { transferId, senderId, piecesSent: {}, piecesReceived: {}, bytesSent: 0, corrupt: 0, rejectsSent: 0 }
}

export function countSent(stats: BroadcastStats, peerId: string, bytes: number) {
  stats.piecesSent[peerId] = (stats.piecesSent[peerId] ?? 0) + 1
  stats.bytesSent += bytes
}

/** What BroadcastSession gives a SendRun or ReceiveRun. */
export interface RunHost {
  readonly selfId: string
  /** The open channel to `peerId`, if any. */
  channel(peerId: string): SwarmChannel | undefined
  /** Every peer with an open channel. */
  connectedPeers(): string[]
  now(): number
  random: () => number
  sha256(bytes: Uint8Array): Promise<Uint8Array>
  createStore(meta: ChunkStoreMeta): Promise<ChunkStore>
  /** No save picker here: export as a download as soon as the file is complete. */
  readonly autoDownload: boolean
  readonly stats: BroadcastStats
  /** Something the view shows changed. */
  changed(): void
}
