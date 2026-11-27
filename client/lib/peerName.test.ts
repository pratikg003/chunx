import { describe, expect, it } from 'vitest'
import { peerName, shortId } from './peerName'

describe('peerName', () => {
  it('is an adjective and an animal, the same for the same peerId', () => {
    expect(peerName('k3Fq-9xA')).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/)
    expect(peerName('k3Fq-9xA')).toBe(peerName('k3Fq-9xA'))
  })

  it('spreads different peerIds over many names', () => {
    const names = new Set<string>()
    for (let i = 0; i < 200; i++) names.add(peerName(`peer${i}`))
    expect(names.size).toBeGreaterThan(180)
  })

  it('shortId is the first 4 characters', () => {
    expect(shortId('k3Fq-9xA')).toBe('k3Fq')
  })
})
