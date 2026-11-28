import { describe, expect, it } from 'vitest'
import { ChunkVerifier, sha256 } from './verifier'

const chunk = (seed: number, length = 64) => Uint8Array.from({ length }, (_, i) => (seed * 31 + i) & 0xff)

async function setup(count = 4) {
  const chunks = Array.from({ length: count }, (_, i) => chunk(i))
  const hashes = await Promise.all(chunks.map(sha256))
  const verifier = new ChunkVerifier({ chunkCount: count, senderId: 'sender', maxHeld: 2 })
  return { chunks, hashes, verifier }
}

describe('sha256', () => {
  it('matches the known digest of "abc"', async () => {
    const digest = await sha256(new TextEncoder().encode('abc'))
    expect(Buffer.from(digest).toString('hex')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

describe('ChunkVerifier', () => {
  it('accepts a matching chunk and rejects a changed one', async () => {
    const { chunks, hashes, verifier } = await setup()
    expect(verifier.addHashes('sender', 0, hashes)).toEqual([])

    expect(verifier.check('peer', 1, chunks[1], await sha256(chunks[1]))).toBe('ok')

    const tampered = chunks[2].slice()
    tampered[10] ^= 1
    expect(verifier.check('peer', 2, tampered, await sha256(tampered))).toBe('corrupt')
  })

  it('holds a chunk whose hash has not arrived, then releases it with a verdict', async () => {
    const { chunks, hashes, verifier } = await setup()
    const tampered = chunks[1].slice()
    tampered[0] ^= 0xff

    expect(verifier.check('a', 0, chunks[0], await sha256(chunks[0]))).toBe('held')
    expect(verifier.check('b', 1, tampered, await sha256(tampered))).toBe('held')
    expect(verifier.heldCount).toBe(2)
    expect(verifier.hasHash(0)).toBe(false)

    const verdicts = verifier.addHashes('sender', 0, hashes.slice(0, 2))
    expect(verdicts).toEqual([
      { index: 0, from: 'a', payload: chunks[0], ok: true },
      { index: 1, from: 'b', payload: tampered, ok: false },
    ])
    expect(verifier.heldCount).toBe(0)
    expect(verifier.hasHash(0)).toBe(true)
  })

  it('ignores HASHES from anyone but the sender', async () => {
    const { chunks, verifier } = await setup()
    const fake = chunk(99)
    const fakeHash = await sha256(fake)

    expect(verifier.check('evil', 0, fake, fakeHash)).toBe('held')
    expect(verifier.addHashes('evil', 0, [fakeHash])).toEqual([])
    expect(verifier.hasHash(0)).toBe(false)
    expect(verifier.heldCount).toBe(1)

    // The real hash still decides.
    const [verdict] = verifier.addHashes('sender', 0, [await sha256(chunks[0])])
    expect(verdict.ok).toBe(false)
  })

  it('keeps the first hash for a chunk', async () => {
    const { chunks, hashes, verifier } = await setup()
    verifier.addHashes('sender', 0, [hashes[0]])
    verifier.addHashes('sender', 0, [hashes[1]])
    expect(verifier.check('peer', 0, chunks[0], hashes[0])).toBe('ok')
  })

  it('ignores runs that are out of range or not whole digests', async () => {
    const { hashes, verifier } = await setup()
    expect(verifier.addHashes('sender', 3, hashes.slice(0, 2))).toEqual([])
    expect(verifier.addHashes('sender', -1, [hashes[0]])).toEqual([])
    expect(verifier.addHashes('sender', 0, [new Uint8Array(31)])).toEqual([])
    for (let i = 0; i < 4; i++) expect(verifier.hasHash(i)).toBe(false)
  })

  it('drops chunks once the hold is full or already has that index', async () => {
    const { chunks, hashes, verifier } = await setup()
    const digests = await Promise.all(chunks.map(sha256))

    expect(verifier.check('a', 0, chunks[0], digests[0])).toBe('held')
    expect(verifier.check('b', 0, chunks[0], digests[0])).toBe('dropped')
    expect(verifier.check('a', 1, chunks[1], digests[1])).toBe('held')
    expect(verifier.check('a', 2, chunks[2], digests[2])).toBe('dropped')
    expect(verifier.check('a', 4, chunks[0], digests[0])).toBe('dropped')

    verifier.addHashes('sender', 0, hashes)
    expect(verifier.heldCount).toBe(0)
    expect(verifier.check('a', 2, chunks[2], digests[2])).toBe('ok')
  })
})
