import { WORDLIST } from './wordlist'

/**
 * Connection verification (roadmap 1.1).
 *
 * Both peers hash their own and the other side's DTLS certificate fingerprint
 * into a short word code. A signaling server that swapped the fingerprints to
 * sit in the middle would leave the two sides with different codes.
 *
 * The fingerprints come from the `a=fingerprint` lines of the local and remote
 * SDP: the browser refuses a DTLS handshake whose certificate doesn't match the
 * remote SDP's fingerprint, so that value is the one that is authenticated.
 */

/** 4 words × 11 bits (2048-word list) = 44 bits. */
export const CODE_WORDS = 4
const BITS_PER_WORD = 11
/** Domain separation, so the digest can't be confused with any other SHA-256 use. */
const HASH_PREFIX = 'chunx-verify-v1'

const FINGERPRINT_LINE = /^a=fingerprint:(\S+)\s+(\S+)\s*$/gim
const SHA256_FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/

export class FingerprintError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FingerprintError'
  }
}

/**
 * Normalized SHA-256 fingerprint(s) of an SDP: other hash algorithms are
 * ignored, values are uppercased, deduplicated (one line per media section is
 * common) and sorted, then joined with `,`. Throws if there's no valid one.
 */
export function sdpFingerprint(sdp: string): string {
  const values = new Set<string>()
  for (const [, algorithm, value] of sdp.matchAll(FINGERPRINT_LINE)) {
    if (algorithm.toLowerCase() !== 'sha-256') continue
    const upper = value.toUpperCase()
    if (!SHA256_FINGERPRINT.test(upper)) throw new FingerprintError(`malformed sha-256 fingerprint: ${value}`)
    values.add(upper)
  }
  if (values.size === 0) throw new FingerprintError('no sha-256 fingerprint in SDP')
  return [...values].sort().join(',')
}

/** Both normalized fingerprints of a connection. Call once the DataChannel is open. */
export function getFingerprints(pc: RTCPeerConnection): { local: string; remote: string } {
  const local = pc.currentLocalDescription ?? pc.localDescription
  const remote = pc.currentRemoteDescription ?? pc.remoteDescription
  if (!local?.sdp || !remote?.sdp) throw new FingerprintError('session descriptions not set')
  return { local: sdpFingerprint(local.sdp), remote: sdpFingerprint(remote.sdp) }
}

/**
 * The verification code for a pair of fingerprints, as `CODE_WORDS` words.
 * The inputs are sorted first, so both peers get the same code whichever side
 * they're on.
 */
export async function verificationCode(localFingerprint: string, remoteFingerprint: string): Promise<string[]> {
  const [first, second] = [localFingerprint, remoteFingerprint].sort()
  const input = new TextEncoder().encode(`${HASH_PREFIX}\n${first}\n${second}`)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input))

  const words: string[] = []
  for (let w = 0; w < CODE_WORDS; w++) {
    words.push(WORDLIST[readBits(digest, w * BITS_PER_WORD, BITS_PER_WORD)])
  }
  return words
}

/** `count` bits of `bytes` starting at bit `start`, most significant bit first. */
function readBits(bytes: Uint8Array, start: number, count: number): number {
  let value = 0
  for (let i = start; i < start + count; i++) {
    value = (value << 1) | ((bytes[i >> 3] >> (7 - (i & 7))) & 1)
  }
  return value
}

/** Convenience for callers: read the fingerprints and compute the code in one go. */
export async function connectionCode(pc: RTCPeerConnection): Promise<string[]> {
  const { local, remote } = getFingerprints(pc)
  return verificationCode(local, remote)
}
