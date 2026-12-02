import type { ChunkStore, ChunkStoreMeta } from '../chunkStore/types'
import type { SwarmChannel } from './channel'
import type { SchedulerTuning } from './scheduler'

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
  /** Requests we cancelled because they timed out. */
  timeouts: number
  /** Broadcaster: chunks that at least one receiver still in the broadcast holds. */
  covered: number
  /** Peers we disconnected for sending bad chunks. */
  droppedPeers: string[]
}

export function newStats(transferId: string, senderId: string): BroadcastStats {
  return {
    transferId, senderId, piecesSent: {}, piecesReceived: {}, bytesSent: 0, corrupt: 0, rejectsSent: 0,
    timeouts: 0, covered: 0, droppedPeers: [],
  }
}

export function countSent(stats: BroadcastStats, peerId: string, bytes: number) {
  stats.piecesSent[peerId] = (stats.piecesSent[peerId] ?? 0) + 1
  stats.bytesSent += bytes
}

/** Another member's part in a broadcast, as this member sees it. */
export interface MemberProgress {
  peerId: string
  /** 0–1: share of the file they hold (when they left, for `left`). */
  progress: number
  status: 'sending' | 'receiving' | 'done' | 'left'
}

/** How a broadcast is going across the group. */
export interface GroupStats {
  /** Bytes per second the receivers gain, summed over the ones we hear from. */
  rate: number
  /** Fewest copies of any chunk among the receivers still here; null with none. */
  minCopies: number | null
}

/** The fewest-copies scan is O(chunks × peers): it runs at most this often. */
export const MIN_COPIES_EVERY_MS = 500

/** Timing and limits of a run. Tests shrink them. */
export interface RunTuning {
  /** How often a receiver checks request timeouts and whether it can still finish. */
  tickMs: number
  /** With the broadcaster gone: give up once some chunk has been unrecoverable this long. */
  settleMs: number
  /** Broadcaster: fail once file reads have kept failing (without a permanent error) this long. */
  readFailMs: number
  scheduler: Partial<SchedulerTuning>
}

export const RUN_DEFAULTS: RunTuning = { tickMs: 500, settleMs: 3000, readFailMs: 10_000, scheduler: {} }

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
  /** Calls `fn` every `ms` until the returned function is called. */
  every(ms: number, fn: () => void): () => void
  /** Close the connection to a peer that misbehaved. */
  dropPeer(peerId: string, reason: string): void
  /** No save picker here: export as a download as soon as the file is complete. */
  readonly autoDownload: boolean
  readonly tuning: RunTuning
  readonly stats: BroadcastStats
  /** Something the view shows changed. */
  changed(): void
}
