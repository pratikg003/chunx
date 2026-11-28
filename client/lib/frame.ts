// ============================================================================
// BINARY CHUNK FRAMES (protocol v2)
//
// Every binary DataChannel message is a frame: a fixed 22-byte header followed
// by the payload. Layout (multi-byte integers big-endian):
//
//   offset  size  field
//   0       1     version     (FRAME_VERSION)
//   1       1     frameType   (FrameType)
//   2       16    transferId  (random bytes; hex in JSON messages)
//   18      4     chunkIndex  (u32)
//   22      n     payload
//
// CHUNK is the only type the 1:1 transfer uses. The others are the mesh
// broadcast (swarm) messages, encoded by lib/swarm/protocol.ts; for them the
// chunkIndex field carries the chunk index (or the first index, for HASHES).
//
// Full spec: docs/specs/protocol.md.
// ============================================================================

export const FRAME_VERSION = 2

export const FrameType = {
  /** One chunk of the file (swarm: PIECE). */
  CHUNK: 1,
  /** Swarm: which chunks the sender holds, packed MSB-first. */
  BITFIELD: 2,
  /** Swarm: the sender just verified one more chunk. */
  HAVE: 3,
  /** Swarm: please send this chunk. */
  REQUEST: 4,
  /** Swarm: no longer need that chunk. */
  CANCEL: 5,
  /** Swarm: can't serve that request. */
  REJECT: 6,
  /** Swarm: the sender holds every chunk. */
  DONE: 7,
  /** Swarm: SHA-256 hashes of a run of chunks, only from the broadcaster. */
  HASHES: 8,
} as const
export type FrameType = (typeof FrameType)[keyof typeof FrameType]

const FRAME_TYPES: ReadonlySet<number> = new Set(Object.values(FrameType))

export const TRANSFER_ID_BYTES = 16
export const HEADER_SIZE = 1 + 1 + TRANSFER_ID_BYTES + 4 // 22

const TRANSFER_ID_RE = /^[0-9a-f]{32}$/
const MAX_U32 = 0xffffffff

export class FrameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FrameError'
  }
}

export interface Frame {
  frameType: FrameType
  transferId: string
  chunkIndex: number
  /** View into the frame's buffer (not a copy). */
  payload: Uint8Array
}

/** A new transfer ID: 16 random bytes as 32 lowercase hex chars. */
export function newTransferId(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(TRANSFER_ID_BYTES)))
}

export function isTransferId(value: unknown): value is string {
  return typeof value === 'string' && TRANSFER_ID_RE.test(value)
}

export function encodeFrame({
  transferId,
  chunkIndex,
  payload,
  frameType = FrameType.CHUNK,
}: {
  transferId: string
  chunkIndex: number
  payload: ArrayBuffer | Uint8Array
  frameType?: FrameType
}): ArrayBuffer {
  if (!isTransferId(transferId)) {
    throw new FrameError(`Invalid transferId: ${transferId}`)
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > MAX_U32) {
    throw new FrameError(`Invalid chunkIndex: ${chunkIndex}`)
  }

  const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload)
  const buf = new ArrayBuffer(HEADER_SIZE + body.byteLength)
  const view = new DataView(buf)
  const bytes = new Uint8Array(buf)

  view.setUint8(0, FRAME_VERSION)
  view.setUint8(1, frameType)
  bytes.set(hexToBytes(transferId), 2)
  view.setUint32(2 + TRANSFER_ID_BYTES, chunkIndex, false)
  bytes.set(body, HEADER_SIZE)
  return buf
}

/** Parses a frame. Throws FrameError if it is too short, has another version, or an unknown type. */
export function decodeFrame(buf: ArrayBuffer): Frame {
  if (buf.byteLength < HEADER_SIZE) {
    throw new FrameError(`Frame too short: ${buf.byteLength} bytes, header is ${HEADER_SIZE}`)
  }

  const view = new DataView(buf)
  const version = view.getUint8(0)
  if (version !== FRAME_VERSION) {
    throw new FrameError(`Unsupported frame version: ${version}`)
  }

  const frameType = view.getUint8(1)
  if (!FRAME_TYPES.has(frameType)) {
    throw new FrameError(`Unknown frame type: ${frameType}`)
  }

  return {
    frameType: frameType as FrameType,
    transferId: bytesToHex(new Uint8Array(buf, 2, TRANSFER_ID_BYTES)),
    chunkIndex: view.getUint32(2 + TRANSFER_ID_BYTES, false),
    payload: new Uint8Array(buf, HEADER_SIZE),
  }
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = ''
  for (const b of bytes) hex += b.toString(16).padStart(2, '0')
  return hex
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}
