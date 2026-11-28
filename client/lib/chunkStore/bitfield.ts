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
