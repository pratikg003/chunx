import { SignalingClient } from './signalingClient'
import { DataChannelControlMessage } from './types'

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
]

const DATACHANNEL_LABEL = 'chunx-transfer'

export type DCMessageHandler = (msg: DataChannelControlMessage | ArrayBuffer) => void

export class PeerConnection {
  private pc: RTCPeerConnection
  private dc: RTCDataChannel | null = null
  private onDataChannelMessage: DCMessageHandler | null = null
  private onChannelOpen: (() => void) | null = null
  private iceCandidateQueue: RTCIceCandidateInit[] = []
  private remoteDescSet = false
  // Signaling peerId of the other side; every OFFER/ANSWER/ICE_CANDIDATE goes `to` it.
  private remotePeerId: string | null = null

  constructor(
    private signaling: SignalingClient,
    private role: 'initiator' | 'answerer'
  ) {
    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS })
    this.setupPCEvents()
  }

  private setupPCEvents() {
    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate && this.remotePeerId) {
        this.signaling.send({ type: 'ICE_CANDIDATE', to: this.remotePeerId, candidate: candidate.toJSON() })
      }
    }
    this.pc.ondatachannel = ({ channel }) => {
      if (this.role === 'answerer') {
        this.attachDataChannel(channel)
      }
    }
  }

  private attachDataChannel(dc: RTCDataChannel) {
    this.dc = dc
    dc.binaryType = 'arraybuffer' // Crucial for large file performance
    dc.onopen = () => {
      this.onChannelOpen?.()
    }
    dc.onmessage = (event) => {
      if (!this.onDataChannelMessage) return
      if (typeof event.data === 'string') {
        this.onDataChannelMessage(JSON.parse(event.data) as DataChannelControlMessage)
      } else {
        this.onDataChannelMessage(event.data as ArrayBuffer)
      }
    }
  }

  async startHandshake(to: string) {
    if (this.role !== 'initiator') throw new Error('Only initiator calls startHandshake')
    this.remotePeerId = to

    const dc = this.pc.createDataChannel(DATACHANNEL_LABEL, { ordered: true })
    this.attachDataChannel(dc)
    const offer = await this.pc.createOffer()
    await this.pc.setLocalDescription(offer)
    this.signaling.send({ type: 'OFFER', to, sdp: offer })
  }

  async handleOffer(sdp: RTCSessionDescriptionInit, from: string) {
    this.remotePeerId = from
    await this.pc.setRemoteDescription(new RTCSessionDescription(sdp))
    const answer = await this.pc.createAnswer()
    await this.pc.setLocalDescription(answer)
    this.signaling.send({ type: 'ANSWER', to: from, sdp: answer })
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

  /** The other side's signaling peerId, once the handshake has started. */
  getRemotePeerId(): string | null { return this.remotePeerId }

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
  onMessage(cb: DCMessageHandler) { this.onDataChannelMessage = cb }
  close() {
    this.dc?.close()
    this.pc.close()
  }
}