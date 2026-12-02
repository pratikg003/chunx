import { PeerConnection, type PeerRole, type PeerSignal } from './peerConnection'
import type { ClientMessage, ServerMessage } from './types'
import { connectionCode } from './verification'

/**
 * Mesh connection manager (roadmap 2.2): one WebRTC connection to every other
 * member of the session.
 *
 * Who connects: the newest member starts a connection to each member already
 * there (`JOINED.peers`); older members wait for the newcomer's `OFFER`. Each
 * pair is therefore started by exactly one side, so offers never cross.
 *
 * A connection whose state becomes `failed` or `closed`, or whose DataChannel
 * closes, is dropped and stays in the list as `failed` until the peer leaves
 * the signaling session, without retry (roadmap 2.7 kept this). A transient
 * `disconnected` state is ignored, since ICE often recovers from it. The one
 * thing retried, once, is answering an offer: if that fails before our ANSWER
 * went out, the offerer can't tell, so a new connection can answer the same offer.
 *
 * Losing the signaling socket doesn't touch the links: the server holds our
 * place while we reconnect (sessionConnection.ts), and PEER_LEFT arrives only
 * for a member that didn't come back in time.
 *
 * No React here: signaling, the connection factory and the verification code
 * are injectable, so the manager can be tested with fakes.
 */

export type PeerLinkState = 'connecting' | 'connected' | 'failed'

/** What the UI shows for one peer. */
export interface PeerInfo {
  peerId: string
  state: PeerLinkState
  /** Verification code words; `null` until computed, `'unavailable'` if it couldn't be. */
  code: string[] | null | 'unavailable'
}

export type PeerLeftReason = 'left' | 'failed'

/** The parts of `SignalingClient` the manager uses. */
export interface SignalingLike {
  send(msg: ClientMessage): void
  onMessage(handler: (msg: ServerMessage) => void): () => void
}

/** The parts of `PeerConnection` the manager uses. */
export interface PeerLink {
  startHandshake(): Promise<void>
  handleOffer(sdp: RTCSessionDescriptionInit): Promise<void>
  handleAnswer(sdp: RTCSessionDescriptionInit): Promise<void>
  handleIceCandidate(candidate: RTCIceCandidateInit): Promise<void>
  onOpen(cb: () => void): void
  onClose(cb: () => void): void
  onConnectionStateChange(cb: (state: RTCPeerConnectionState) => void): void
  close(): void
}

export interface PeerManagerOptions<L extends PeerLink> {
  signaling: SignalingLike
  createPeer: (peerId: string, role: PeerRole, sendSignal: (msg: PeerSignal) => void) => L
  /** Verification code for an open link (see verification.ts). */
  computeCode: (link: L) => Promise<string[]>
}

interface Entry<L> {
  info: PeerInfo
  /** `null` while waiting for a newer peer's offer. */
  link: L | null
  /** The peer's ICE candidates that arrived before our ANSWER went out, kept for a retry. */
  earlyIce: RTCIceCandidateInit[]
  /** We have sent our OFFER or ANSWER on `link`. */
  described: boolean
}

type Listener<A extends unknown[]> = (...args: A) => void

export class PeerManager<L extends PeerLink = PeerConnection> {
  private entries = new Map<string, Entry<L>>()
  private selfId: string | null = null
  private unsubscribe: () => void
  private destroyed = false

  private connectedListeners = new Set<Listener<[string, L]>>()
  private leftListeners = new Set<Listener<[string, PeerLeftReason]>>()
  private changeListeners = new Set<Listener<[PeerInfo[]]>>()

  constructor(private opts: PeerManagerOptions<L>) {
    this.unsubscribe = opts.signaling.onMessage((msg) => this.handleSignal(msg))
  }

  /** This client's peerId, once `JOINED` has arrived. */
  getSelfId(): string | null { return this.selfId }

  /** Every known peer, in the order this client learned about them. */
  getPeers(): PeerInfo[] {
    return [...this.entries.values()].map((e) => ({ ...e.info }))
  }

  /** The connection to `peerId`, if there is a live one. */
  getLink(peerId: string): L | undefined {
    const entry = this.entries.get(peerId)
    return entry?.link && entry.info.state !== 'failed' ? entry.link : undefined
  }

  /** A peer's DataChannel opened. */
  onPeerConnected(cb: Listener<[string, L]>) { return this.listen(this.connectedListeners, cb) }
  /** A peer left the session, or its connection failed. Fired at most once per peer. */
  onPeerLeft(cb: Listener<[string, PeerLeftReason]>) { return this.listen(this.leftListeners, cb) }
  /** The peer list changed. */
  onChange(cb: Listener<[PeerInfo[]]>) { return this.listen(this.changeListeners, cb) }

  /**
   * Close the connection to `peerId` (e.g. it sent bad data). It is listed
   * as failed and onPeerLeft fires, as for a connection that failed.
   */
  drop(peerId: string, reason: string) {
    const link = this.entries.get(peerId)?.link
    if (link) this.fail(peerId, link, reason)
  }

  /** Stop listening to signaling and close every connection. */
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.unsubscribe()
    for (const entry of this.entries.values()) entry.link?.close()
    this.entries.clear()
    this.connectedListeners.clear()
    this.leftListeners.clear()
    this.changeListeners.clear()
  }

  // ---------------------------------------------------------------------------

  private handleSignal(msg: ServerMessage) {
    if (this.destroyed) return
    switch (msg.type) {
      case 'JOINED':
        if (this.selfId) return // a second JOINED would be a server bug
        this.selfId = msg.peerId
        // We're the newest member: connect to everyone already here.
        this.offerTo(msg.peers)
        break

      case 'RESUMED':
        // Our signaling socket came back. Links that kept working are left
        // alone; we connect to anyone who joined a restored session before
        // we got back (they wait for our offer).
        this.offerTo(msg.connect)
        break

      case 'PEER_JOINED':
        // A newer member: it will send us an offer.
        if (msg.peerId === this.selfId || this.entries.has(msg.peerId)) return
        this.entries.set(msg.peerId, { info: { peerId: msg.peerId, state: 'connecting', code: null }, link: null, earlyIce: [], described: false })
        this.emitChange()
        break

      case 'OFFER': {
        const entry = this.entries.get(msg.from)
        if (msg.from === this.selfId || entry?.link || entry?.info.state === 'failed') return
        this.answer(msg.from, msg.sdp, entry?.earlyIce ?? [], true)
        this.emitChange()
        break
      }

      case 'ANSWER': {
        const link = this.getLink(msg.from)
        link?.handleAnswer(msg.sdp).catch((err) => this.fail(msg.from, link, err))
        break
      }

      case 'ICE_CANDIDATE': {
        const entry = this.entries.get(msg.from)
        if (!entry || entry.info.state === 'failed') return
        if (!entry.described) entry.earlyIce.push(msg.candidate)
        if (entry.link) this.addIce(msg.from, entry.link, msg.candidate)
        break
      }

      case 'PEER_LEFT': {
        const entry = this.entries.get(msg.peerId)
        if (!entry) return
        this.entries.delete(msg.peerId)
        entry.link?.close()
        if (entry.info.state !== 'failed') this.emitLeft(msg.peerId, 'left')
        this.emitChange()
        break
      }
    }
  }

  /** Starts a connection to each of `peerIds` we don't know yet. */
  private offerTo(peerIds: string[]) {
    for (const peerId of peerIds) {
      if (peerId === this.selfId || this.entries.has(peerId)) continue
      const link = this.addPeer(peerId, 'initiator')
      link.startHandshake().catch((err) => this.fail(peerId, link, err))
    }
    this.emitChange()
  }

  /** Answers `peerId`'s offer on a new connection; `retry` allows a second attempt. */
  private answer(peerId: string, sdp: RTCSessionDescriptionInit, ice: RTCIceCandidateInit[], retry: boolean) {
    const link = this.addPeer(peerId, 'answerer', ice)
    link.handleOffer(sdp).catch((err) => {
      const entry = this.current(peerId, link)
      if (!entry) return
      // Once our ANSWER is out, the peer is tied to this connection.
      if (!retry || entry.described || entry.info.state !== 'connecting') {
        this.fail(peerId, link, err)
        return
      }
      console.warn(`[PEERS] Answering ${peerId} failed, trying once more:`, err)
      this.answer(peerId, sdp, entry.earlyIce, false)
      link.close()
    })
    // PeerConnection queues these until the offer is applied.
    for (const candidate of ice) this.addIce(peerId, link, candidate)
  }

  private addPeer(peerId: string, role: PeerRole, earlyIce: RTCIceCandidateInit[] = []): L {
    const entry: Entry<L> = { info: { peerId, state: 'connecting', code: null }, link: null, earlyIce, described: false }
    const link = this.opts.createPeer(peerId, role, (signal) => {
      if (signal.type !== 'ICE_CANDIDATE') {
        entry.described = true
        entry.earlyIce = []
      }
      this.opts.signaling.send({ ...signal, to: peerId })
    })
    entry.link = link
    this.entries.set(peerId, entry)

    link.onOpen(() => this.handleOpen(peerId, link))
    link.onClose(() => this.fail(peerId, link, 'DataChannel closed'))
    link.onConnectionStateChange((state) => {
      if (state === 'failed' || state === 'closed') this.fail(peerId, link, `connection ${state}`)
    })
    return link
  }

  private handleOpen(peerId: string, link: L) {
    const entry = this.current(peerId, link)
    if (!entry || entry.info.state !== 'connecting') return
    entry.info.state = 'connected'
    this.emitChange()
    for (const cb of this.connectedListeners) cb(peerId, link)

    // DTLS is up once the channel opens, so both descriptions are final.
    this.opts.computeCode(link)
      .then((words) => words, (err) => {
        console.error('[PEERS] Could not compute verification code:', err)
        return 'unavailable' as const
      })
      .then((code) => {
        const e = this.current(peerId, link)
        if (!e) return
        e.info.code = code
        this.emitChange()
      })
  }

  private addIce(peerId: string, link: L, candidate: RTCIceCandidateInit) {
    link.handleIceCandidate(candidate).catch((err) => console.warn(`[PEERS] Bad ICE candidate from ${peerId}:`, err))
  }

  /** Drop a connection that failed; the peer stays listed until it leaves. */
  private fail(peerId: string, link: L, reason: unknown) {
    const entry = this.current(peerId, link)
    if (!entry || entry.info.state === 'failed') return
    console.warn(`[PEERS] Connection to ${peerId} dropped:`, reason)
    entry.info.state = 'failed'
    link.close()
    this.emitLeft(peerId, 'failed')
    this.emitChange()
  }

  /** The entry for `peerId`, if `link` is still its connection. */
  private current(peerId: string, link: L): Entry<L> | undefined {
    if (this.destroyed) return undefined
    const entry = this.entries.get(peerId)
    return entry?.link === link ? entry : undefined
  }

  private listen<A extends unknown[]>(set: Set<Listener<A>>, cb: Listener<A>) {
    set.add(cb)
    return () => { set.delete(cb) }
  }

  private emitLeft(peerId: string, reason: PeerLeftReason) {
    for (const cb of this.leftListeners) cb(peerId, reason)
  }

  private emitChange() {
    const peers = this.getPeers()
    for (const cb of this.changeListeners) cb(peers)
  }
}

/** A `PeerManager` over real WebRTC connections. */
export function createPeerManager(signaling: SignalingLike): PeerManager<PeerConnection> {
  return new PeerManager<PeerConnection>({
    signaling,
    createPeer: (peerId, role, sendSignal) => new PeerConnection(peerId, sendSignal, role),
    computeCode: (link) => connectionCode(link.getRTCPeerConnection()),
  })
}
