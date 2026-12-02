import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PeerRole, PeerSignal } from './peerConnection'
import { PeerManager, type PeerLink, type SignalingLike } from './peerManager'
import type { ClientMessage, ServerMessage } from './types'

class FakeSignaling implements SignalingLike {
  sent: ClientMessage[] = []
  private handlers: Array<(msg: ServerMessage) => void> = []
  send(msg: ClientMessage) { this.sent.push(msg) }
  onMessage(handler: (msg: ServerMessage) => void) {
    this.handlers.push(handler)
    return () => { this.handlers = this.handlers.filter((h) => h !== handler) }
  }
  deliver(msg: ServerMessage) { this.handlers.forEach((h) => h(msg)) }
  get listenerCount() { return this.handlers.length }
}

class FakeLink implements PeerLink {
  closed = false
  offers: RTCSessionDescriptionInit[] = []
  answers: RTCSessionDescriptionInit[] = []
  candidates: RTCIceCandidateInit[] = []
  handshakeStarted = false
  private openCb: (() => void) | null = null
  private closeCb: (() => void) | null = null
  private stateCb: ((s: RTCPeerConnectionState) => void) | null = null

  constructor(readonly peerId: string, readonly role: PeerRole, readonly sendSignal: (msg: PeerSignal) => void) {}

  async startHandshake() {
    this.handshakeStarted = true
    this.sendSignal({ type: 'OFFER', sdp: { type: 'offer', sdp: `offer-to-${this.peerId}` } })
  }
  async handleOffer(sdp: RTCSessionDescriptionInit) {
    this.offers.push(sdp)
    this.sendSignal({ type: 'ANSWER', sdp: { type: 'answer', sdp: `answer-to-${this.peerId}` } })
  }
  async handleAnswer(sdp: RTCSessionDescriptionInit) { this.answers.push(sdp) }
  async handleIceCandidate(c: RTCIceCandidateInit) { this.candidates.push(c) }
  onOpen(cb: () => void) { this.openCb = cb }
  onClose(cb: () => void) { this.closeCb = cb }
  onConnectionStateChange(cb: (s: RTCPeerConnectionState) => void) { this.stateCb = cb }
  close() { this.closed = true }

  open() { this.openCb?.() }
  channelClosed() { this.closeCb?.() }
  setState(s: RTCPeerConnectionState) { this.stateCb?.(s) }
}

const SDP: RTCSessionDescriptionInit = { type: 'offer', sdp: 'remote' }

let signaling: FakeSignaling
let links: FakeLink[]
let computeCode: ReturnType<typeof vi.fn<(link: FakeLink) => Promise<string[]>>>
let manager: PeerManager<FakeLink>

const linkTo = (peerId: string) => links.filter((l) => l.peerId === peerId).at(-1)
const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  signaling = new FakeSignaling()
  links = []
  computeCode = vi.fn(async (link: FakeLink) => ['code', 'for', link.peerId, 'x'])
  manager = new PeerManager<FakeLink>({
    signaling,
    createPeer: (peerId, role, sendSignal) => {
      const link = new FakeLink(peerId, role, sendSignal)
      links.push(link)
      return link
    },
    computeCode,
  })
})

describe('who starts each connection', () => {
  it('the newest member offers to every peer already in the session', () => {
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a', 'b', 'c'], broadcastHolder: null })

    expect(links.map((l) => [l.peerId, l.role, l.handshakeStarted])).toEqual([
      ['a', 'initiator', true],
      ['b', 'initiator', true],
      ['c', 'initiator', true],
    ])
    expect(signaling.sent.map((m) => [m.type, 'to' in m && m.to])).toEqual([
      ['OFFER', 'a'],
      ['OFFER', 'b'],
      ['OFFER', 'c'],
    ])
    expect(manager.getSelfId()).toBe('me')
    expect(manager.getPeers().map((p) => [p.peerId, p.state])).toEqual([
      ['a', 'connecting'],
      ['b', 'connecting'],
      ['c', 'connecting'],
    ])
  })

  it('after a signaling reconnect, keeps its links and offers only to those RESUMED lists', () => {
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a'], broadcastHolder: null })
    linkTo('a')!.open()
    signaling.deliver({ type: 'RESUMED', connect: [] })
    expect(links).toHaveLength(1)

    // A restored session: 'fresh' joined while we were away and waits for our offer.
    signaling.deliver({ type: 'RESUMED', connect: ['a', 'fresh'] })
    expect(links.map((l) => [l.peerId, l.role])).toEqual([['a', 'initiator'], ['fresh', 'initiator']])
    expect(linkTo('a')!.closed).toBe(false)
    expect(signaling.sent.at(-1)).toMatchObject({ type: 'OFFER', to: 'fresh' })
    expect(manager.getPeers().map((p) => [p.peerId, p.state])).toEqual([['a', 'connected'], ['fresh', 'connecting']])
  })

  it('the first member offers to nobody', () => {
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: [], broadcastHolder: null })
    expect(links).toEqual([])
    expect(signaling.sent).toEqual([])
  })

  it('waits for a later member to offer, then answers it', async () => {
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: [], broadcastHolder: null })
    signaling.deliver({ type: 'PEER_JOINED', peerId: 'late' })

    expect(links).toEqual([])
    expect(manager.getPeers()).toEqual([{ peerId: 'late', state: 'connecting', code: null }])

    signaling.deliver({ type: 'OFFER', from: 'late', sdp: SDP })
    await flush()
    expect(linkTo('late')?.role).toBe('answerer')
    expect(linkTo('late')?.offers).toEqual([SDP])
    expect(signaling.sent).toEqual([{ type: 'ANSWER', to: 'late', sdp: { type: 'answer', sdp: 'answer-to-late' } }])
  })

  it('ignores a second offer from a peer it already has a connection to', () => {
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a'], broadcastHolder: null })
    signaling.deliver({ type: 'OFFER', from: 'a', sdp: SDP })
    signaling.deliver({ type: 'PEER_JOINED', peerId: 'b' })
    signaling.deliver({ type: 'OFFER', from: 'b', sdp: SDP })
    signaling.deliver({ type: 'OFFER', from: 'b', sdp: SDP })
    expect(links.map((l) => [l.peerId, l.role])).toEqual([['a', 'initiator'], ['b', 'answerer']])
  })

  it('routes ANSWER and ICE_CANDIDATE to the connection they came from', async () => {
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a', 'b'], broadcastHolder: null })
    signaling.deliver({ type: 'ANSWER', from: 'b', sdp: SDP })
    signaling.deliver({ type: 'ICE_CANDIDATE', from: 'a', candidate: { candidate: 'cand-a' } })
    signaling.deliver({ type: 'ICE_CANDIDATE', from: 'stranger', candidate: { candidate: 'x' } })
    await flush()
    expect(linkTo('a')?.answers).toEqual([])
    expect(linkTo('b')?.answers).toEqual([SDP])
    expect(linkTo('a')?.candidates).toEqual([{ candidate: 'cand-a' }])
    expect(linkTo('b')?.candidates).toEqual([])
  })

  it('keeps ICE candidates that arrive before the offer, and passes them on after it', async () => {
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: [], broadcastHolder: null })
    signaling.deliver({ type: 'PEER_JOINED', peerId: 'b' })
    signaling.deliver({ type: 'ICE_CANDIDATE', from: 'b', candidate: { candidate: 'early' } })
    signaling.deliver({ type: 'OFFER', from: 'b', sdp: SDP })
    signaling.deliver({ type: 'ICE_CANDIDATE', from: 'b', candidate: { candidate: 'late' } })
    await flush()
    expect(linkTo('b')?.candidates).toEqual([{ candidate: 'early' }, { candidate: 'late' }])
  })

  it('adds `to` to the ICE candidates a connection sends', () => {
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a'], broadcastHolder: null })
    linkTo('a')!.sendSignal({ type: 'ICE_CANDIDATE', candidate: { candidate: 'mine' } })
    expect(signaling.sent.at(-1)).toEqual({ type: 'ICE_CANDIDATE', to: 'a', candidate: { candidate: 'mine' } })
  })
})

describe('connected peers', () => {
  it('marks the peer connected when its channel opens, then adds the verification code', async () => {
    const connected: string[] = []
    manager.onPeerConnected((peerId, link) => {
      expect(link).toBe(linkTo(peerId))
      connected.push(peerId)
    })
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a'], broadcastHolder: null })

    linkTo('a')!.open()
    expect(connected).toEqual(['a'])
    expect(manager.getPeers()).toEqual([{ peerId: 'a', state: 'connected', code: null }])

    await flush()
    expect(computeCode).toHaveBeenCalledTimes(1)
    expect(manager.getPeers()[0].code).toEqual(['code', 'for', 'a', 'x'])
    expect(manager.getLink('a')).toBe(linkTo('a'))
  })

  it("shows the code as unavailable if it can't be computed", async () => {
    computeCode.mockRejectedValueOnce(new Error('no fingerprint'))
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a'], broadcastHolder: null })
    linkTo('a')!.open()
    await flush()
    expect(manager.getPeers()[0].code).toBe('unavailable')
  })

  it('reports list changes to listeners', () => {
    const snapshots: string[][] = []
    manager.onChange((peers) => snapshots.push(peers.map((p) => `${p.peerId}:${p.state}`)))
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a'], broadcastHolder: null })
    signaling.deliver({ type: 'PEER_JOINED', peerId: 'b' })
    linkTo('a')!.open()
    expect(snapshots).toEqual([['a:connecting'], ['a:connecting', 'b:connecting'], ['a:connected', 'b:connecting']])
  })
})

describe('clean-up', () => {
  it('closes and removes a peer that leaves, keeping the others', () => {
    const left: Array<[string, string]> = []
    manager.onPeerLeft((peerId, reason) => left.push([peerId, reason]))
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a', 'b'], broadcastHolder: null })
    linkTo('a')!.open()
    linkTo('b')!.open()

    signaling.deliver({ type: 'PEER_LEFT', peerId: 'a' })
    expect(linkTo('a')!.closed).toBe(true)
    expect(linkTo('b')!.closed).toBe(false)
    expect(left).toEqual([['a', 'left']])
    expect(manager.getPeers().map((p) => p.peerId)).toEqual(['b'])
    expect(manager.getLink('a')).toBeUndefined()

    // Late messages from the departed peer are ignored.
    signaling.deliver({ type: 'ANSWER', from: 'a', sdp: SDP })
    expect(linkTo('a')!.answers).toEqual([])
  })

  it('removes a peer that left before it ever offered', () => {
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: [], broadcastHolder: null })
    signaling.deliver({ type: 'PEER_JOINED', peerId: 'b' })
    signaling.deliver({ type: 'PEER_LEFT', peerId: 'b' })
    expect(manager.getPeers()).toEqual([])
  })

  it.each([
    ['connection failed', (l: FakeLink) => l.setState('failed')],
    ['connection closed', (l: FakeLink) => l.setState('closed')],
    ['DataChannel closed', (l: FakeLink) => l.channelClosed()],
    ['drop() (it sent bad data)', (l: FakeLink) => manager.drop(l.peerId, 'bad chunks')],
  ])('drops a peer on %s, keeps it listed as failed until it leaves', (_, breakIt) => {
    const left: Array<[string, string]> = []
    manager.onPeerLeft((peerId, reason) => left.push([peerId, reason]))
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a'], broadcastHolder: null })
    const link = linkTo('a')!
    link.open()

    breakIt(link)
    breakIt(link)
    expect(link.closed).toBe(true)
    expect(left).toEqual([['a', 'failed']])
    expect(manager.getPeers()[0].state).toBe('failed')
    expect(manager.getLink('a')).toBeUndefined()

    // No new connection for a failed peer, and no second "left" when it goes.
    signaling.deliver({ type: 'OFFER', from: 'a', sdp: SDP })
    expect(links).toHaveLength(1)
    signaling.deliver({ type: 'PEER_LEFT', peerId: 'a' })
    expect(left).toEqual([['a', 'failed']])
    expect(manager.getPeers()).toEqual([])
  })

  it('ignores a transient disconnected state', () => {
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a'], broadcastHolder: null })
    linkTo('a')!.open()
    linkTo('a')!.setState('disconnected')
    expect(manager.getPeers()[0].state).toBe('connected')
    expect(linkTo('a')!.closed).toBe(false)
  })

  describe('answering an offer fails', () => {
    let left: unknown[][]
    /** Runs `impl` instead of the next handleOffer() call. */
    const nextOffer = (impl: (this: FakeLink) => Promise<void>) =>
      vi.spyOn(FakeLink.prototype, 'handleOffer').mockImplementationOnce(impl)
    const answers = () => signaling.sent.filter((m) => m.type === 'ANSWER')

    beforeEach(() => {
      left = []
      manager.onPeerLeft((...args) => left.push(args))
      signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: [], broadcastHolder: null })
      signaling.deliver({ type: 'PEER_JOINED', peerId: 'b' })
    })
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('answers once more on a new connection, with the candidates so far', async () => {
      nextOffer(() => Promise.reject(new Error('no identity')))
      signaling.deliver({ type: 'ICE_CANDIDATE', from: 'b', candidate: { candidate: 'early' } })
      signaling.deliver({ type: 'OFFER', from: 'b', sdp: SDP })
      signaling.deliver({ type: 'ICE_CANDIDATE', from: 'b', candidate: { candidate: 'during' } })
      await flush()
      signaling.deliver({ type: 'ICE_CANDIDATE', from: 'b', candidate: { candidate: 'after' } })

      expect(links).toHaveLength(2)
      const [first, second] = links
      expect(first.closed).toBe(true)
      expect(second.closed).toBe(false)
      expect(second.offers).toEqual([SDP])
      expect(second.candidates.map((c) => c.candidate)).toEqual(['early', 'during', 'after'])
      expect(answers()).toHaveLength(1)

      second.open()
      expect(manager.getPeers()[0].state).toBe('connected')
      expect(left).toEqual([])
    })

    it('drops the peer if the second attempt fails too', async () => {
      vi.spyOn(FakeLink.prototype, 'handleOffer').mockRejectedValue(new Error('bad sdp'))
      signaling.deliver({ type: 'OFFER', from: 'b', sdp: SDP })
      await flush()

      expect(links.map((l) => l.closed)).toEqual([true, true])
      expect(manager.getPeers()[0].state).toBe('failed')
      expect(left).toEqual([['b', 'failed']])
    })

    it('does not retry once the ANSWER has gone out', async () => {
      nextOffer(async function () {
        this.sendSignal({ type: 'ANSWER', sdp: { type: 'answer', sdp: 'x' } })
        throw new Error('bad candidate')
      })
      signaling.deliver({ type: 'OFFER', from: 'b', sdp: SDP })
      await flush()

      expect(links).toHaveLength(1)
      expect(manager.getPeers()[0].state).toBe('failed')
    })

    it('does not retry for a peer that left meanwhile', async () => {
      nextOffer(() => Promise.reject(new Error('no identity')))
      signaling.deliver({ type: 'OFFER', from: 'b', sdp: SDP })
      signaling.deliver({ type: 'PEER_LEFT', peerId: 'b' })
      await flush()

      expect(links).toHaveLength(1)
      expect(manager.getPeers()).toEqual([])
      expect(left).toEqual([['b', 'left']])
    })
  })

  it('destroy closes every connection and stops listening', () => {
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a', 'b'], broadcastHolder: null })
    manager.destroy()
    expect(links.every((l) => l.closed)).toBe(true)
    expect(signaling.listenerCount).toBe(0)
    expect(manager.getPeers()).toEqual([])
  })

  it('does not report a connection opening after destroy', () => {
    const connected = vi.fn()
    manager.onPeerConnected(connected)
    signaling.deliver({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: ['a'], broadcastHolder: null })
    manager.destroy()
    linkTo('a')!.open()
    expect(connected).not.toHaveBeenCalled()
  })
})
