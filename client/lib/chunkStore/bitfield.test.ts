import { describe, expect, it } from 'vitest'
import { Bitfield } from './bitfield'

describe('Bitfield', () => {
  it('sets bits MSB-first and leaves unused trailing bits zero', () => {
    const b = new Bitfield(10)
    expect(b.toBytes()).toEqual(new Uint8Array([0, 0]))
    b.set(0)
    b.set(7)
    b.set(9)
    expect(b.toBytes()).toEqual(new Uint8Array([0b1000_0001, 0b0100_0000]))
    expect([0, 1, 7, 8, 9].map((i) => b.has(i))).toEqual([true, false, true, false, true])
  })

  it('counts set bits once and reports completeness', () => {
    const b = new Bitfield(3)
    expect(b.set(2)).toBe(true)
    expect(b.set(2)).toBe(false)
    expect(b.count).toBe(1)
    b.set(0)
    expect(b.isComplete()).toBe(false)
    b.set(1)
    expect(b.isComplete()).toBe(true)
  })

  it('treats out-of-range bits as unset and refuses to set them', () => {
    const b = new Bitfield(4)
    expect(b.has(-1)).toBe(false)
    expect(b.has(4)).toBe(false)
    expect(b.has(1.5)).toBe(false)
    expect(() => b.set(4)).toThrow(RangeError)
  })

  it.each([0, 1, 7, 8, 9, 13, 16])('round-trips through fromBytes with the last chunk set (size %i)', (size) => {
    const b = new Bitfield(size)
    if (size > 0) {
      b.set(0)
      b.set(size - 1)
    }
    const copy = Bitfield.fromBytes(size, b.toBytes())
    expect(copy.toBytes()).toEqual(b.toBytes())
    expect(copy.count).toBe(b.count)
    if (size > 0) expect(copy.has(size - 1)).toBe(true)
    expect(copy.has(size)).toBe(false)
  })

  it('fromBytes copies its input', () => {
    const bytes = new Uint8Array([0x80])
    const b = Bitfield.fromBytes(8, bytes)
    bytes[0] = 0
    expect(b.has(0)).toBe(true)
  })

  it.each([
    ['too short', 9, [0xff]],
    ['too long', 8, [0xff, 0]],
    ['empty bitfield with a byte', 0, [0]],
    ['trailing bit set (size 9)', 9, [0, 0b0100_0000]],
    ['trailing bit set (size 13)', 13, [0, 0b0000_0100]],
  ])('fromBytes rejects %s', (_, size, bytes) => {
    expect(() => Bitfield.fromBytes(size as number, new Uint8Array(bytes as number[]))).toThrow(RangeError)
  })

  it.each([0, 1, 7, 8, 13])('fill sets every bit and leaves trailing bits zero (size %i)', (size) => {
    const b = new Bitfield(size)
    if (size > 0) b.set(0) // a held bit must not be counted twice
    b.fill()
    expect(b.isComplete()).toBe(true)
    expect(b.count).toBe(size)
    expect(() => Bitfield.fromBytes(size, b.toBytes())).not.toThrow()
    expect(Bitfield.fromBytes(size, b.toBytes()).count).toBe(size)
  })

  it('returns a copy, and an empty file is complete', () => {
    const b = new Bitfield(8)
    b.toBytes()[0] = 0xff
    expect(b.has(0)).toBe(false)
    expect(new Bitfield(0).isComplete()).toBe(true)
    expect(new Bitfield(0).toBytes().byteLength).toBe(0)
  })
})
