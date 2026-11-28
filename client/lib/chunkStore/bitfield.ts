/**
 * Which chunks of a file are held. Bit order is MSB-first: chunk i is bit
 * (0x80 >> (i % 8)) of byte i >> 3, and unused bits in the last byte are 0.
 */
export class Bitfield {
  private readonly bits: Uint8Array
  private held = 0

  constructor(readonly size: number) {
    this.bits = new Uint8Array(Math.ceil(size / 8))
  }

  /**
   * Builds a bitfield from raw bytes (copied). Throws RangeError unless there
   * are exactly ceil(size / 8) bytes and every unused trailing bit is 0.
   */
  static fromBytes(size: number, bytes: Uint8Array): Bitfield {
    const b = new Bitfield(size)
    if (bytes.byteLength !== b.bits.byteLength) {
      throw new RangeError(`bitfield for ${size} bits needs ${b.bits.byteLength} bytes, got ${bytes.byteLength}`)
    }
    const spare = b.bits.byteLength * 8 - size
    if (spare > 0 && (bytes[bytes.byteLength - 1] & ((1 << spare) - 1)) !== 0) {
      throw new RangeError('bitfield has trailing bits set past the last chunk')
    }
    b.bits.set(bytes)
    for (const byte of b.bits) b.held += popcount(byte)
    return b
  }

  has(i: number): boolean {
    if (!Number.isInteger(i) || i < 0 || i >= this.size) return false
    return (this.bits[i >> 3] & (0x80 >> (i & 7))) !== 0
  }

  /** Marks chunk i as held. Returns false if it already was. */
  set(i: number): boolean {
    if (!Number.isInteger(i) || i < 0 || i >= this.size) throw new RangeError(`bit ${i} out of range`)
    if (this.has(i)) return false
    this.bits[i >> 3] |= 0x80 >> (i & 7)
    this.held++
    return true
  }

  /** Marks every chunk as held. */
  fill() {
    if (this.size === 0) return
    this.bits.fill(0xff)
    const spare = this.bits.byteLength * 8 - this.size
    this.bits[this.bits.byteLength - 1] &= 0xff << spare
    this.held = this.size
  }

  get count(): number {
    return this.held
  }

  isComplete(): boolean {
    return this.held === this.size
  }

  /** A copy of the raw bytes. */
  toBytes(): Uint8Array {
    return this.bits.slice()
  }
}

function popcount(byte: number): number {
  let n = 0
  for (let b = byte; b; b &= b - 1) n++
  return n
}
