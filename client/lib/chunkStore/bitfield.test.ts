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

  it('returns a copy, and an empty file is complete', () => {
    const b = new Bitfield(8)
    b.toBytes()[0] = 0xff
    expect(b.has(0)).toBe(false)
    expect(new Bitfield(0).isComplete()).toBe(true)
    expect(new Bitfield(0).toBytes().byteLength).toBe(0)
  })
})
