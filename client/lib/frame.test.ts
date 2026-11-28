import { describe, expect, it } from 'vitest'
import {
  decodeFrame,
  encodeFrame,
  FRAME_VERSION,
  FrameError,
  FrameType,
  HEADER_SIZE,
  isTransferId,
  newTransferId,
} from './frame'

const ID = '00112233445566778899aabbccddeeff'

describe('encodeFrame / decodeFrame', () => {
  it('uses the documented header layout', () => {
    const buf = encodeFrame({ transferId: ID, chunkIndex: 0x01020304, payload: new Uint8Array([0xaa, 0xbb]) })
    const bytes = new Uint8Array(buf)

    expect(HEADER_SIZE).toBe(22)
    expect(bytes.length).toBe(24)
    expect(bytes[0]).toBe(FRAME_VERSION)
    expect(bytes[1]).toBe(FrameType.CHUNK)
    expect(Array.from(bytes.slice(2, 18))).toEqual([
      0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff,
    ])
    expect(Array.from(bytes.slice(18, 22))).toEqual([1, 2, 3, 4]) // big-endian
    expect(Array.from(bytes.slice(22))).toEqual([0xaa, 0xbb])
  })

  it.each([
    ['empty payload', 0, new Uint8Array(0)],
    ['max u32 index', 0xffffffff, new Uint8Array([7])],
    ['full 64 KB chunk', 42, Uint8Array.from({ length: 64 * 1024 }, (_, i) => i & 0xff)],
  ])('round-trips: %s', (_, chunkIndex, payload) => {
    const frame = decodeFrame(encodeFrame({ transferId: ID, chunkIndex, payload }))

    expect(frame.frameType).toBe(FrameType.CHUNK)
    expect(frame.transferId).toBe(ID)
    expect(frame.chunkIndex).toBe(chunkIndex)
    expect(frame.payload).toEqual(payload)
  })

  it('accepts an ArrayBuffer payload', () => {
    const payload = new Uint8Array([1, 2, 3]).buffer
    expect(Array.from(decodeFrame(encodeFrame({ transferId: ID, chunkIndex: 1, payload })).payload)).toEqual([1, 2, 3])
  })

  it('rejects a wrong version byte', () => {
    const buf = encodeFrame({ transferId: ID, chunkIndex: 0, payload: new Uint8Array(4) })
    new Uint8Array(buf)[0] = 1
    expect(() => decodeFrame(buf)).toThrow(FrameError)
    expect(() => decodeFrame(buf)).toThrow(/version/)
  })

  it.each([0, 1, HEADER_SIZE - 1])('rejects a frame that is too short (%i bytes)', (size) => {
    const buf = new ArrayBuffer(size)
    if (size > 0) new Uint8Array(buf)[0] = FRAME_VERSION
    expect(() => decodeFrame(buf)).toThrow(/too short/)
  })

  it.each(Object.entries(FrameType))('decodes frame type %s', (_, frameType) => {
    const frame = decodeFrame(encodeFrame({ transferId: ID, chunkIndex: 5, payload: new Uint8Array([9]), frameType }))
    expect(frame.frameType).toBe(frameType)
    expect(frame.chunkIndex).toBe(5)
  })

  it('rejects an unknown frame type', () => {
    const buf = encodeFrame({ transferId: ID, chunkIndex: 0, payload: new Uint8Array(0) })
    new Uint8Array(buf)[1] = 99
    expect(() => decodeFrame(buf)).toThrow(/frame type/)
  })

  it.each(['', 'abc', ID.toUpperCase(), ID + '00', 'zz' + ID.slice(2)])('refuses to encode transferId %j', (transferId) => {
    expect(() => encodeFrame({ transferId, chunkIndex: 0, payload: new Uint8Array(0) })).toThrow(FrameError)
  })

  it.each([-1, 1.5, 0x100000000, NaN])('refuses to encode chunkIndex %s', (chunkIndex) => {
    expect(() => encodeFrame({ transferId: ID, chunkIndex, payload: new Uint8Array(0) })).toThrow(FrameError)
  })
})

describe('newTransferId', () => {
  it('returns 32 lowercase hex chars, different each time', () => {
    const ids = new Set(Array.from({ length: 100 }, () => newTransferId()))
    expect(ids.size).toBe(100)
    for (const id of ids) expect(isTransferId(id)).toBe(true)
  })
})
