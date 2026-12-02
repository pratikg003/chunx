import { MAX_CONTROL_MESSAGE } from './transferConstants'
import { DataChannelControlMessage } from './types'

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
]

const DATACHANNEL_LABEL = 'chunx-transfer'

export type DCMessageHandler = (msg: DataChannelControlMessage | ArrayBuffer) => void

/** A signaling message for the remote peer; the caller adds the `to` field. */
export type PeerSignal =
  | { type: 'OFFER'; sdp: RTCSessionDescriptionInit }
  | { type: 'ANSWER'; sdp: RTCSessionDescriptionInit }
  | { type: 'ICE_CANDIDATE'; candidate: RTCIceCandidateInit }

export type PeerRole = 'initiator' | 'answerer'

/** One WebRTC connection, with one DataChannel, to one remote peer. */
export class PeerConnection {
  private pc: RTCPeerConnection
  private dc: RTCDataChannel | null = null
  private onDataChannelMessage: DCMessageHandler | null = null
  private onChannelOpen: (() => void) | null = null
  private onChannelClose: (() => void) | null = null
  private onStateChange: ((state: RTCPeerConnectionState) => void) | null = null
  private iceCandidateQueue: RTCIceCandidateInit[] = []
  private remoteDescSet = false
  private closed = false

  /**
   * @param remotePeerId the other side's signaling peerId
   * @param sendSignal delivers OFFER / ANSWER / ICE_CANDIDATE to that peer
   */
  constructor(
    readonly remotePeerId: string,
    private sendSignal: (msg: PeerSignal) => void,
    private role: PeerRole
  ) {
    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS })
    this.setupPCEvents()
  }

  private setupPCEvents() {
    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.sendSignal({ type: 'ICE_CANDIDATE', candidate: candidate.toJSON() })
    }
    this.pc.ondatachannel = ({ channel }) => {
      if (this.role === 'answerer') {
        this.attachDataChannel(channel)
      }
    }
    this.pc.onconnectionstatechange = () => {
      if (!this.closed) this.onStateChange?.(this.pc.connectionState)
    }
  }

  private attachDataChannel(dc: RTCDataChannel) {
    this.dc = dc
    dc.binaryType = 'arraybuffer' // Crucial for large file performance
    dc.onopen = () => {
      this.onChannelOpen?.()
    }
    dc.onclose = () => {
      if (!this.closed) this.onChannelClose?.()
    }
    dc.onmessage = (event) => {
      if (!this.onDataChannelMessage) return
      if (typeof event.data === 'string') {
        // Every real control message is tiny; don't parse a huge one.
        if (event.data.length > MAX_CONTROL_MESSAGE) {
          console.warn(`[PEER] Ignoring a ${event.data.length}-character control message`)
          return
        }
        let msg: DataChannelControlMessage
        try {
          msg = JSON.parse(event.data) as DataChannelControlMessage
        } catch {
          console.warn('[PEER] Ignoring a control message that is not JSON')
          return
        }
        this.onDataChannelMessage(msg)
      } else {
        this.onDataChannelMessage(event.data as ArrayBuffer)
      }
    }
  }

  /** Initiator only: create the DataChannel and send the offer. */
  async startHandshake() {
    if (this.role !== 'initiator') throw new Error('Only initiator calls startHandshake')
    const dc = this.pc.createDataChannel(DATACHANNEL_LABEL, { ordered: true })
    this.attachDataChannel(dc)
    const offer = await this.pc.createOffer()
    await this.pc.setLocalDescription(offer)
    this.sendSignal({ type: 'OFFER', sdp: offer })
  }

  async handleOffer(sdp: RTCSessionDescriptionInit) {
    await this.pc.setRemoteDescription(new RTCSessionDescription(sdp))
    const answer = await this.pc.createAnswer()
    await this.pc.setLocalDescription(answer)
    this.sendSignal({ type: 'ANSWER', sdp: answer })
    await this.drainCandidateQueue()
  }

  async handleAnswer(sdp: RTCSessionDescriptionInit) {
    await this.pc.setRemoteDescription(new RTCSessionDescription(sdp))
    await this.drainCandidateQueue()
  }

  async handleIceCandidate(candidate: RTCIceCandidateInit) {
    if (!this.remoteDescSet) {
      this.iceCandidateQueue.push(candidate)
      return
    }
    await this.pc.addIceCandidate(new RTCIceCandidate(candidate))
  }

  private async drainCandidateQueue() {
    this.remoteDescSet = true
    for (const c of this.iceCandidateQueue) {
      await this.pc.addIceCandidate(new RTCIceCandidate(c))
    }
    this.iceCandidateQueue = []
  }

  getDataChannel(): RTCDataChannel | null { return this.dc }

  /** The underlying connection, e.g. for `connectionCode()` in verification.ts. */
  getRTCPeerConnection(): RTCPeerConnection { return this.pc }

  /** Send a JSON control message to the peer. Does nothing if the channel isn't open. */
  sendControl(msg: DataChannelControlMessage) {
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(msg))
  }

  onOpen(cb: () => void) {
    this.onChannelOpen = cb
    if (this.dc?.readyState === 'open') cb()
  }
  /** The DataChannel closed without `close()` being called here. */
  onClose(cb: () => void) { this.onChannelClose = cb }
  /** `RTCPeerConnection.connectionState` changes; not reported after `close()`. */
  onConnectionStateChange(cb: (state: RTCPeerConnectionState) => void) { this.onStateChange = cb }
  onMessage(cb: DCMessageHandler) { this.onDataChannelMessage = cb }

  close() {
    if (this.closed) return
    this.closed = true
    this.dc?.close()
    this.pc.close()
  }
}
