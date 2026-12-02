// ============================================================================
// SWARM WIRE PROTOCOL (mesh broadcast)
//
// Messages peers exchange during a broadcast. MANIFEST is a JSON control
// message (it carries strings); every other message is a binary frame with
// the standard 22-byte header from frame.ts, where the u32 chunkIndex field
// holds the chunk index (or the first index, for HASHES):
//
//   type      frameType  index        payload
//   PIECE     CHUNK=1    chunk        the chunk's bytes
//   BITFIELD  2          0            ceil(chunkCount/8) bytes, MSB-first
//   HAVE      3          chunk        empty
//   REQUEST   4          chunk        empty
//   CANCEL    5          chunk        empty
//   REJECT    6          chunk        empty
//   DONE      7          0            empty
//   HASHES    8          first chunk  n × 32-byte SHA-256 digests
//
// decodeSwarmMessage checks only the shape of a frame. validateSwarmMessage
// then checks it against the current transfer (transferId, chunk range,
// who may send it). Full spec: docs/specs/protocol.md §2.4.
// ============================================================================

import { Bitfield } from '../chunkStore/bitfield'
import { ChunkStoreError, expectedChunkLength, validateMeta, type ChunkStoreMeta } from '../chunkStore/types'
import { decodeFrame, encodeFrame, FrameError, FrameType, isTransferId } from '../frame'
import { CHUNK_SIZE, MAX_FILE_SIZE, MAX_MIME_LENGTH, MAX_NAME_LENGTH } from '../transferConstants'

/** Bytes in one SHA-256 digest. */
export const HASH_BYTES = 32
/** Most hashes one HASHES message may carry (a 64 KiB payload). */
export const MAX_HASHES_PER_MESSAGE = 2048

/** The transfer a broadcast is about: the MANIFEST's fields. */
export interface SwarmManifest extends ChunkStoreMeta {
  transferId: string
}

type IndexMessageType = 'HAVE' | 'REQUEST' | 'CANCEL' | 'REJECT'

export type SwarmMessage =
  | { type: 'PIECE'; transferId: string; index: number; payload: Uint8Array }
  | { type: 'BITFIELD'; transferId: string; bits: Uint8Array }
  | { type: IndexMessageType; transferId: string; index: number }
  | { type: 'DONE'; transferId: string }
  | { type: 'HASHES'; transferId: string; start: number; hashes: Uint8Array[] }

const INDEX_TYPES: Record<IndexMessageType, FrameType> = {
  HAVE: FrameType.HAVE,
  REQUEST: FrameType.REQUEST,
  CANCEL: FrameType.CANCEL,
  REJECT: FrameType.REJECT,
}

const INDEX_TYPE_BY_FRAME = new Map<number, IndexMessageType>(
  Object.entries(INDEX_TYPES).map(([type, frameType]) => [frameType, type as IndexMessageType]),
)

const EMPTY = new Uint8Array(0)

/** Encodes a swarm message as a binary frame. Throws FrameError on bad fields. */
export function encodeSwarmMessage(msg: SwarmMessage): ArrayBuffer {
  const { transferId } = msg
  switch (msg.type) {
    case 'PIECE':
      return encodeFrame({ transferId, frameType: FrameType.CHUNK, chunkIndex: msg.index, payload: msg.payload })
    case 'BITFIELD':
      return encodeFrame({ transferId, frameType: FrameType.BITFIELD, chunkIndex: 0, payload: msg.bits })
    case 'DONE':
      return encodeFrame({ transferId, frameType: FrameType.DONE, chunkIndex: 0, payload: EMPTY })
    case 'HASHES': {
      const n = msg.hashes.length
      if (n === 0 || n > MAX_HASHES_PER_MESSAGE) {
        throw new FrameError(`HASHES must carry 1..${MAX_HASHES_PER_MESSAGE} hashes, got ${n}`)
      }
      const payload = new Uint8Array(n * HASH_BYTES)
      msg.hashes.forEach((h, i) => {
        if (h.byteLength !== HASH_BYTES) throw new FrameError(`hash ${i} has ${h.byteLength} bytes, expected ${HASH_BYTES}`)
        payload.set(h, i * HASH_BYTES)
      })
      return encodeFrame({ transferId, frameType: FrameType.HASHES, chunkIndex: msg.start, payload })
    }
    default:
      return encodeFrame({ transferId, frameType: INDEX_TYPES[msg.type], chunkIndex: msg.index, payload: EMPTY })
  }
}

/**
 * Decodes a binary frame into a swarm message. Throws FrameError if the frame
 * is malformed. Byte fields are views into `buf`, not copies.
 */
export function decodeSwarmMessage(buf: ArrayBuffer): SwarmMessage {
  const { frameType, transferId, chunkIndex, payload } = decodeFrame(buf)

  switch (frameType) {
    case FrameType.CHUNK:
      return { type: 'PIECE', transferId, index: chunkIndex, payload }
    case FrameType.BITFIELD:
      requireIndexZero('BITFIELD', chunkIndex)
      return { type: 'BITFIELD', transferId, bits: payload }
    case FrameType.DONE:
      requireIndexZero('DONE', chunkIndex)
      requireEmpty('DONE', payload)
      return { type: 'DONE', transferId }
    case FrameType.HASHES: {
      const n = payload.byteLength / HASH_BYTES
      if (!Number.isInteger(n) || n === 0 || n > MAX_HASHES_PER_MESSAGE) {
        throw new FrameError(`HASHES payload of ${payload.byteLength} bytes is not 1..${MAX_HASHES_PER_MESSAGE} hashes`)
      }
      const hashes = Array.from({ length: n }, (_, i) => payload.subarray(i * HASH_BYTES, (i + 1) * HASH_BYTES))
      return { type: 'HASHES', transferId, start: chunkIndex, hashes }
    }
  }

  const type = INDEX_TYPE_BY_FRAME.get(frameType)
  if (!type) throw new FrameError(`Not a swarm frame type: ${frameType}`)
  requireEmpty(type, payload)
  return { type, transferId, index: chunkIndex }
}

function requireIndexZero(type: string, index: number) {
  if (index !== 0) throw new FrameError(`${type} must have index 0, got ${index}`)
}

function requireEmpty(type: string, payload: Uint8Array) {
  if (payload.byteLength !== 0) throw new FrameError(`${type} must have an empty payload, got ${payload.byteLength} bytes`)
}

/**
 * Parses a MANIFEST control message. Returns null unless it is valid (see
 * readManifest).
 */
export function parseManifest(value: unknown): SwarmManifest | null {
  const result = readManifest(value)
  return typeof result === 'string' ? null : result
}

/**
 * Parses a MANIFEST control message, or returns why it must be dropped. It
 * needs a valid transferId, a string name and mimeType of bounded length,
 * `chunkSize === CHUNK_SIZE`, `size <= MAX_FILE_SIZE` and a matching
 * chunkCount. Nothing per chunk is allocated before these checks pass.
 */
export function readManifest(value: unknown): SwarmManifest | string {
  if (typeof value !== 'object' || value === null) return 'not an object'
  const m = value as Record<string, unknown>
  if (m.type !== 'MANIFEST') return 'not a MANIFEST'
  if (!isTransferId(m.transferId)) return 'bad transferId'
  if (typeof m.name !== 'string' || typeof m.mimeType !== 'string') return 'name or mimeType is not a string'
  if (m.name.length > MAX_NAME_LENGTH) return `name longer than ${MAX_NAME_LENGTH} characters`
  if (m.mimeType.length > MAX_MIME_LENGTH) return `mimeType longer than ${MAX_MIME_LENGTH} characters`
  if (m.chunkSize !== CHUNK_SIZE) return `chunkSize ${String(m.chunkSize)} is not ${CHUNK_SIZE}`
  if (typeof m.size !== 'number' || !(m.size <= MAX_FILE_SIZE)) return `size ${String(m.size)} is over ${MAX_FILE_SIZE}`
  const manifest = {
    transferId: m.transferId,
    name: m.name,
    size: m.size,
    mimeType: m.mimeType,
    chunkSize: m.chunkSize,
    chunkCount: m.chunkCount,
  } as SwarmManifest
  try {
    validateMeta(manifest)
  } catch (err) {
    if (err instanceof ChunkStoreError) return err.message
    throw err
  }
  return manifest
}

/** True if a MANIFEST from `from` may be accepted: only the broadcaster sends one. */
export function isFromSender(from: string, senderId: string): boolean {
  return from === senderId
}

/** What validateSwarmMessage checks a message against. */
export interface SwarmContext {
  manifest: SwarmManifest
  /** peerId of the broadcaster. Only it may send HASHES. */
  senderId: string
}

/**
 * Checks a decoded message against the current transfer. Returns why it must
 * be dropped, or null if it is acceptable. Does not check hashes.
 */
export function validateSwarmMessage(msg: SwarmMessage, from: string, ctx: SwarmContext): string | null {
  const { manifest } = ctx
  if (msg.transferId !== manifest.transferId) return `message for another transfer (${msg.transferId})`

  switch (msg.type) {
    case 'DONE':
      return null
    case 'BITFIELD':
      try {
        Bitfield.fromBytes(manifest.chunkCount, msg.bits)
      } catch (err) {
        return `bad BITFIELD: ${(err as Error).message}`
      }
      return null
    case 'HASHES':
      if (!isFromSender(from, ctx.senderId)) return `HASHES from ${from}, who is not the sender`
      if (msg.start + msg.hashes.length > manifest.chunkCount) {
        return `HASHES for chunks ${msg.start}..${msg.start + msg.hashes.length - 1} past chunk count ${manifest.chunkCount}`
      }
      return null
  }

  if (msg.index >= manifest.chunkCount) return `${msg.type} for chunk ${msg.index} past chunk count ${manifest.chunkCount}`
  if (msg.type === 'PIECE') {
    const expected = expectedChunkLength(manifest, msg.index)
    if (msg.payload.byteLength !== expected) {
      return `PIECE ${msg.index} has ${msg.payload.byteLength} bytes, expected ${expected}`
    }
  }
  return null
}
