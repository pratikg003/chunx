import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CODE_WORDS, FingerprintError, getFingerprints, sdpFingerprint, verificationCode } from './verification'
import { WORDLIST } from './wordlist'

const FP_A = 'AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89'
const FP_B = '10:32:54:76:98:BA:DC:FE:10:32:54:76:98:BA:DC:FE:10:32:54:76:98:BA:DC:FE:10:32:54:76:98:BA:DC:FE'

/** Every single-hex-digit variant of a fingerprint. */
function oneCharVariants(fp: string): string[] {
  const out: string[] = []
  for (let i = 0; i < fp.length; i++) {
    if (fp[i] === ':') continue
    const replacement = fp[i] === '0' ? '1' : '0'
    out.push(fp.slice(0, i) + replacement + fp.slice(i + 1))
  }
  return out
}

describe('wordlist', () => {
  it('is the unmodified BIP-39 English list', () => {
    expect(WORDLIST).toHaveLength(2048)
    expect(new Set(WORDLIST).size).toBe(2048)
    const hash = createHash('sha256').update(WORDLIST.join('\n') + '\n').digest('hex')
    expect(hash).toBe('2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda')
  })
})

describe('verificationCode', () => {
  it('carries at least 40 bits', async () => {
    expect(CODE_WORDS * Math.log2(WORDLIST.length)).toBeGreaterThanOrEqual(40)
    const code = await verificationCode(FP_A, FP_B)
    expect(code).toHaveLength(CODE_WORDS)
    for (const word of code) expect(WORDLIST).toContain(word)
  })

  it('is deterministic and independent of argument order', async () => {
    const ab = await verificationCode(FP_A, FP_B)
    expect(await verificationCode(FP_A, FP_B)).toEqual(ab)
    expect(await verificationCode(FP_B, FP_A)).toEqual(ab)
  })

  it('changes when any single character of either fingerprint changes', async () => {
    const base = (await verificationCode(FP_A, FP_B)).join(' ')
    for (const a of oneCharVariants(FP_A)) {
      expect((await verificationCode(a, FP_B)).join(' ')).not.toBe(base)
    }
    for (const b of oneCharVariants(FP_B)) {
      expect((await verificationCode(FP_A, b)).join(' ')).not.toBe(base)
    }
  })

  it('differs when a middleman swaps in its own certificate', async () => {
    // Each victim pairs its own fingerprint with the attacker's.
    const FP_M = oneCharVariants(FP_A)[5]
    const seenByA = await verificationCode(FP_A, FP_M)
    const seenByB = await verificationCode(FP_B, FP_M)
    expect(seenByA).not.toEqual(seenByB)
  })
})

describe('sdpFingerprint', () => {
  const lower = FP_A.toLowerCase()

  it('keeps only sha-256, uppercases, dedupes and sorts', () => {
    const sdp = [
      'v=0',
      'a=fingerprint:sha-1 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD',
      `a=fingerprint:sha-256 ${FP_B}`,
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      `a=fingerprint:SHA-256 ${lower}`,
      `a=fingerprint:sha-256 ${FP_A}`,
    ].join('\r\n')
    expect(sdpFingerprint(sdp)).toBe([FP_A, FP_B].sort().join(','))
  })

  it('throws when there is no sha-256 fingerprint', () => {
    expect(() => sdpFingerprint('v=0\r\na=fingerprint:sha-1 AA:BB\r\n')).toThrow(FingerprintError)
    expect(() => sdpFingerprint('v=0\r\n')).toThrow(FingerprintError)
  })

  it('throws on a malformed sha-256 fingerprint', () => {
    expect(() => sdpFingerprint('a=fingerprint:sha-256 AB:CD\r\n')).toThrow(FingerprintError)
  })
})

describe('getFingerprints', () => {
  const desc = (fp: string) => ({ type: 'offer', sdp: `v=0\r\na=fingerprint:sha-256 ${fp}\r\n` })

  it('reads the local and remote fingerprints, preferring the current descriptions', () => {
    const pc = {
      currentLocalDescription: desc(FP_A),
      localDescription: desc(FP_B),
      currentRemoteDescription: null,
      remoteDescription: desc(FP_B),
    } as unknown as RTCPeerConnection
    expect(getFingerprints(pc)).toEqual({ local: FP_A, remote: FP_B })
  })

  it('throws before both descriptions are set', () => {
    const pc = {
      currentLocalDescription: null,
      localDescription: desc(FP_A),
      currentRemoteDescription: null,
      remoteDescription: null,
    } as unknown as RTCPeerConnection
    expect(() => getFingerprints(pc)).toThrow(FingerprintError)
  })
})
