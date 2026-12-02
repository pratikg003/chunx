import { describe, expect, it } from 'vitest'
import { encodeFrame, FrameError, FrameType } from '../frame'
import {
  decodeSwarmMessage,
  encodeSwarmMessage,
  HASH_BYTES,
  isFromSender,
  MAX_HASHES_PER_MESSAGE,
  parseManifest,
  readManifest,
  validateSwarmMessage,
  type SwarmContext,
  type SwarmManifest,
  type SwarmMessage,
} from './protocol'
import { CHUNK_SIZE, MAX_FILE_SIZE, MAX_MIME_LENGTH, MAX_NAME_LENGTH } from '../transferConstants'

const ID = '00112233445566778899aabbccddeeff'
const OTHER_ID = 'ffeeddccbbaa99887766554433221100'

const hash = (seed: number) => Uint8Array.from({ length: HASH_BYTES }, (_, i) => (seed + i) & 0xff)

describe('encodeSwarmMessage / decodeSwarmMessage', () => {
  const messages: SwarmMessage[] = [
    { type: 'PIECE', transferId: ID, index: 7, payload: Uint8Array.from({ length: 1000 }, (_, i) => i & 0xff) },
    { type: 'PIECE', transferId: ID, index: 0, payload: new Uint8Array(0) },
    { type: 'BITFIELD', transferId: ID, bits: new Uint8Array([0b1010_0000, 0b1000_0000]) },
    { type: 'BITFIELD', transferId: ID, bits: new Uint8Array(0) },
    { type: 'HAVE', transferId: ID, index: 3 },
    { type: 'REQUEST', transferId: ID, index: 0xffffffff },
    { type: 'CANCEL', transferId: ID, index: 0 },
    { type: 'REJECT', transferId: ID, index: 12 },
    { type: 'DONE', transferId: ID },
    { type: 'HASHES', transferId: ID, start: 64, hashes: [hash(1), hash(2), hash(3)] },
    { type: 'HASHES', transferId: ID, start: 0, hashes: Array.from({ length: MAX_HASHES_PER_MESSAGE }, (_, i) => hash(i)) },
  ]

  it.each(messages.map((m) => [m.type, m] as const))('round-trips %s', (_, msg) => {
    expect(decodeSwarmMessage(encodeSwarmMessage(msg))).toEqual(msg)
  })

  it('uses the frame type and index field from the spec', () => {
    const bytes = new Uint8Array(encodeSwarmMessage({ type: 'HASHES', transferId: ID, start: 0x0102, hashes: [hash(0)] }))
    expect(bytes[1]).toBe(FrameType.HASHES)
    expect(Array.from(bytes.slice(18, 22))).toEqual([0, 0, 1, 2])
    expect(bytes.byteLength).toBe(22 + HASH_BYTES)

    const have = new Uint8Array(encodeSwarmMessage({ type: 'HAVE', transferId: ID, index: 9 }))
    expect(have[1]).toBe(FrameType.HAVE)
    expect(have.byteLength).toBe(22)
  })

  it.each([
    ['HAVE with a payload', FrameType.HAVE, 1, 1],
    ['REQUEST with a payload', FrameType.REQUEST, 1, 1],
    ['CANCEL with a payload', FrameType.CANCEL, 1, 4],
    ['REJECT with a payload', FrameType.REJECT, 1, 1],
    ['DONE with a payload', FrameType.DONE, 0, 1],
    ['DONE with a non-zero index', FrameType.DONE, 1, 0],
    ['BITFIELD with a non-zero index', FrameType.BITFIELD, 3, 1],
    ['empty HASHES', FrameType.HASHES, 0, 0],
    ['HASHES that are not whole digests', FrameType.HASHES, 0, HASH_BYTES + 1],
    ['too many HASHES', FrameType.HASHES, 0, (MAX_HASHES_PER_MESSAGE + 1) * HASH_BYTES],
  ] as const)('rejects %s', (_, frameType, chunkIndex, payloadBytes) => {
    const buf = encodeFrame({ transferId: ID, frameType, chunkIndex, payload: new Uint8Array(payloadBytes) })
    expect(() => decodeSwarmMessage(buf)).toThrow(FrameError)
  })

  it('rejects frames that fail to decode at all', () => {
    expect(() => decodeSwarmMessage(new ArrayBuffer(5))).toThrow(FrameError)
    const buf = encodeSwarmMessage({ type: 'DONE', transferId: ID })
    new Uint8Array(buf)[1] = 99
    expect(() => decodeSwarmMessage(buf)).toThrow(/frame type/)
  })

  it('refuses to encode bad HASHES', () => {
    expect(() => encodeSwarmMessage({ type: 'HASHES', transferId: ID, start: 0, hashes: [] })).toThrow(FrameError)
    expect(() =>
      encodeSwarmMessage({ type: 'HASHES', transferId: ID, start: 0, hashes: [new Uint8Array(31)] }),
    ).toThrow(FrameError)
    expect(() =>
      encodeSwarmMessage({
        type: 'HASHES',
        transferId: ID,
        start: 0,
        hashes: Array.from({ length: MAX_HASHES_PER_MESSAGE + 1 }, () => hash(0)),
      }),
    ).toThrow(FrameError)
  })
})

describe('parseManifest', () => {
  const size = 2 * CHUNK_SIZE + 150
  const good = { type: 'MANIFEST', transferId: ID, name: 'a.bin', size, mimeType: '', chunkSize: CHUNK_SIZE, chunkCount: 3 }

  it('accepts a valid manifest and keeps only its fields', () => {
    expect(parseManifest({ ...good, extra: 1 })).toEqual({
      transferId: ID,
      name: 'a.bin',
      size,
      mimeType: '',
      chunkSize: CHUNK_SIZE,
      chunkCount: 3,
    })
    expect(parseManifest({ ...good, size: 0, chunkCount: 0 })).not.toBeNull()
    const largest = { ...good, size: MAX_FILE_SIZE, chunkCount: MAX_FILE_SIZE / CHUNK_SIZE }
    expect(parseManifest(largest)).not.toBeNull()
    expect(parseManifest({ ...good, name: 'n'.repeat(MAX_NAME_LENGTH), mimeType: 'm'.repeat(MAX_MIME_LENGTH) })).not.toBeNull()
  })

  it.each([
    ['a chunkSize of 1 with a huge size', { ...good, chunkSize: 1, size: 2 ** 50, chunkCount: 2 ** 50 }, /chunkSize 1 is not/],
    ['a chunkSize larger than a DataChannel message', { ...good, chunkSize: 2 ** 20, chunkCount: 1 }, /chunkSize/],
    ['a size over the limit', { ...good, size: MAX_FILE_SIZE + 1, chunkCount: MAX_FILE_SIZE / CHUNK_SIZE + 1 }, /over/],
    ['an infinite size', { ...good, size: Infinity }, /over/],
    ['a NaN size', { ...good, size: NaN }, /over/],
    ['a long name', { ...good, name: 'n'.repeat(MAX_NAME_LENGTH + 1) }, /name longer/],
    ['a long mimeType', { ...good, mimeType: 'm'.repeat(MAX_MIME_LENGTH + 1) }, /mimeType longer/],
  ])('rejects %s, saying why', (_, value, reason) => {
    expect(readManifest(value)).toMatch(reason)
    expect(parseManifest(value)).toBeNull()
  })

  it.each([
    ['null', null],
    ['a string', 'MANIFEST'],
    ['another type', { ...good, type: 'FILE_END' }],
    ['a bad transferId', { ...good, transferId: 'abc' }],
    ['a missing name', { ...good, name: undefined }],
    ['a non-string mimeType', { ...good, mimeType: 1 }],
    ['a negative size', { ...good, size: -1 }],
    ['a fractional size', { ...good, size: 1.5 }],
    ['a string size', { ...good, size: '150' }],
    ['a zero chunkSize', { ...good, chunkSize: 0 }],
    ['a wrong chunkCount', { ...good, chunkCount: 2 }],
  ])('rejects %s', (_, value) => {
    expect(parseManifest(value)).toBeNull()
  })
})

describe('validateSwarmMessage', () => {
  // 10 chunks of 100 bytes, the last one 50 bytes.
  const manifest: SwarmManifest = { transferId: ID, name: 'f', size: 950, mimeType: '', chunkSize: 100, chunkCount: 10 }
  const ctx: SwarmContext = { manifest, senderId: 'sender' }

  it.each<[string, SwarmMessage, string]>([
    ['a PIECE', { type: 'PIECE', transferId: ID, index: 2, payload: new Uint8Array(100) }, 'peer'],
    ['the short last PIECE', { type: 'PIECE', transferId: ID, index: 9, payload: new Uint8Array(50) }, 'peer'],
    ['a BITFIELD', { type: 'BITFIELD', transferId: ID, bits: new Uint8Array([0xff, 0b1100_0000]) }, 'peer'],
    ['a HAVE for the last chunk', { type: 'HAVE', transferId: ID, index: 9 }, 'peer'],
    ['a REQUEST', { type: 'REQUEST', transferId: ID, index: 0 }, 'peer'],
    ['a DONE', { type: 'DONE', transferId: ID }, 'peer'],
    ['HASHES from the sender up to the last chunk', { type: 'HASHES', transferId: ID, start: 8, hashes: [hash(0), hash(1)] }, 'sender'],
  ])('accepts %s', (_, msg, from) => {
    expect(validateSwarmMessage(msg, from, ctx)).toBeNull()
  })

  it.each<[string, SwarmMessage, string, RegExp]>([
    ['another transfer', { type: 'HAVE', transferId: OTHER_ID, index: 0 }, 'peer', /another transfer/],
    ['an index past the end', { type: 'REQUEST', transferId: ID, index: 10 }, 'peer', /past chunk count/],
    ['a PIECE past the end', { type: 'PIECE', transferId: ID, index: 10, payload: new Uint8Array(0) }, 'peer', /past chunk count/],
    ['a short PIECE', { type: 'PIECE', transferId: ID, index: 0, payload: new Uint8Array(99) }, 'peer', /expected 100/],
    ['a full-size last PIECE', { type: 'PIECE', transferId: ID, index: 9, payload: new Uint8Array(100) }, 'peer', /expected 50/],
    ['a BITFIELD of the wrong length', { type: 'BITFIELD', transferId: ID, bits: new Uint8Array(1) }, 'peer', /BITFIELD/],
    ['a BITFIELD with trailing bits', { type: 'BITFIELD', transferId: ID, bits: new Uint8Array([0, 0b0010_0000]) }, 'peer', /BITFIELD/],
    ['HASHES from a non-sender', { type: 'HASHES', transferId: ID, start: 0, hashes: [hash(0)] }, 'peer', /not the sender/],
    ['HASHES past the end', { type: 'HASHES', transferId: ID, start: 9, hashes: [hash(0), hash(1)] }, 'sender', /past chunk count/],
  ])('drops %s', (_, msg, from, reason) => {
    expect(validateSwarmMessage(msg, from, ctx)).toMatch(reason)
  })

  it('accepts a MANIFEST only from the sender', () => {
    expect(isFromSender('sender', 'sender')).toBe(true)
    expect(isFromSender('peer', 'sender')).toBe(false)
  })
})
