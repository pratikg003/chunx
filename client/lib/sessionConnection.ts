import type { SignalingLike } from './peerManager'
import type { SocketStatus, Timers } from './signalingClient'
import type { ClientMessage, ServerMessage } from './types'

/**
 * Membership of one session over a reconnecting signaling socket.
 *
 * The first socket sends `JOIN_SESSION`. Every later one sends
 * `RESUME_SESSION` with the peerId and resumeToken from `JOINED`, so the
 * server keeps us as the same member (and keeps our peers' WebRTC links
 * alive). Messages sent while we aren't a member on the current socket wait
 * in an outbox and go out after `JOINED` / `RESUMED`.
 */

export type ConnectionStatus =
  /** First connection, not joined yet. */
  | 'connecting'
  | 'connected'
  /** Lost the socket; trying again. */
  | 'reconnecting'
  /** Reconnecting for `unreachableAfterMs` without success. */
  | 'unreachable'
  /** The server wouldn't take us back (`RESUME_FAILED`): we are out of the session. */
  | 'lost'
  /** Closed by us, or the session doesn't exist, is full, or the server refused the join (`RATE_LIMITED`). */
  | 'closed'

/** The parts of `SignalingClient` used here. */
export interface SocketClientLike {
  readonly status: SocketStatus
  send(msg: ClientMessage): boolean
  onMessage(handler: (msg: ServerMessage) => void): () => void
  onStatus(cb: (status: SocketStatus) => void): () => void
  onOpen(cb: () => void): () => void
  close(): void
}

export interface SessionConnectionOptions {
  code: string
  client: SocketClientLike
  /** We are broadcasting: a server that lost the session gives us the lock back. */
  holding?: () => boolean
  /** How long reconnecting lasts before the status says `unreachable` (default 10 s). */
  unreachableAfterMs?: number
  timers?: Timers
}

/** Most messages kept while disconnected; later ones are dropped. */
const OUTBOX_MAX = 256

const browserTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
}

export class SessionConnection implements SignalingLike {
  private peerId: string | null = null
  private token: string | null = null
  /** We are a member on the current socket. */
  private member = false
  private outbox: ClientMessage[] = []
  private _status: ConnectionStatus = 'connecting'
  private unreachableTimer: unknown = null
  private retryTimer: unknown = null
  private readonly handlers = new Set<(msg: ServerMessage) => void>()
  private readonly statusListeners = new Set<(status: ConnectionStatus) => void>()
  private readonly offs: (() => void)[]
  private readonly timers: Timers

  constructor(private readonly opts: SessionConnectionOptions) {
    this.timers = opts.timers ?? browserTimers
    const { client } = opts
    this.offs = [
      client.onOpen(() => this.hello()),
      client.onMessage((msg) => this.handle(msg)),
      client.onStatus((status) => this.socketStatus(status)),
    ]
    this.armUnreachable()
    if (client.status === 'open') this.hello()
  }

  get status(): ConnectionStatus { return this._status }

  /** Sends now, or once we are a member again. */
  send(msg: ClientMessage) {
    if (this.member && this.opts.client.send(msg)) return
    if (this._status === 'lost' || this._status === 'closed') return
    if (this.outbox.length < OUTBOX_MAX) this.outbox.push(msg)
  }

  onMessage(handler: (msg: ServerMessage) => void): () => void {
    this.handlers.add(handler)
    return () => { this.handlers.delete(handler) }
  }

  onStatus(cb: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(cb)
    return () => { this.statusListeners.delete(cb) }
  }

  close() {
    this.finish('closed')
  }

  // ---------------------------------------------------------------------------

  private hello() {
    const { client, code } = this.opts
    if (this.peerId && this.token) {
      client.send({ type: 'RESUME_SESSION', code, peerId: this.peerId, resumeToken: this.token, holding: this.opts.holding?.() ?? false })
    } else {
      client.send({ type: 'JOIN_SESSION', code })
    }
  }

  private handle(msg: ServerMessage) {
    switch (msg.type) {
      case 'JOINED':
        if (this.peerId) return // a second JOINED would be a server bug
        this.peerId = msg.peerId
        this.token = msg.resumeToken
        this.becameMember()
        break
      case 'RESUMED':
        this.becameMember()
        break
      case 'RESUME_FAILED':
        this.emit(msg)
        this.finish('lost')
        return
      case 'SESSION_NOT_FOUND':
      case 'SESSION_FULL':
        this.emit(msg)
        this.finish('closed')
        return
      case 'RATE_LIMITED':
        // Resuming: we are still a member while the server holds our place,
        // so ask again on this socket once allowed. Joining: give up.
        if (this.peerId) {
          this.timers.clearTimeout(this.retryTimer)
          this.retryTimer = this.timers.setTimeout(() => {
            if (!this.member && this.opts.client.status === 'open') this.hello()
          }, msg.retryAfterMs)
          return
        }
        this.emit(msg)
        this.finish('closed')
        return
    }
    this.emit(msg)
  }

  private becameMember() {
    this.member = true
    this.timers.clearTimeout(this.unreachableTimer)
    this.setStatus('connected')
    const queued = this.outbox
    this.outbox = []
    for (const msg of queued) this.send(msg)
  }

  private socketStatus(status: SocketStatus) {
    if (status === 'open' || status === 'connecting') return
    this.member = false
    if (status === 'closed') {
      this.finish('closed')
      return
    }
    if (this._status === 'connected') {
      this.setStatus('reconnecting')
      this.armUnreachable()
    }
  }

  private armUnreachable() {
    this.timers.clearTimeout(this.unreachableTimer)
    this.unreachableTimer = this.timers.setTimeout(() => {
      if (!this.member && (this._status === 'connecting' || this._status === 'reconnecting')) this.setStatus('unreachable')
    }, this.opts.unreachableAfterMs ?? 10_000)
  }

  private finish(status: 'lost' | 'closed') {
    if (this._status === 'lost' || this._status === 'closed') return
    this.member = false
    this.outbox = []
    this.timers.clearTimeout(this.unreachableTimer)
    this.timers.clearTimeout(this.retryTimer)
    this.setStatus(status)
    for (const off of this.offs) off()
    this.opts.client.close()
  }

  private emit(msg: ServerMessage) {
    for (const h of this.handlers) h(msg)
  }

  private setStatus(status: ConnectionStatus) {
    if (this._status === status) return
    this._status = status
    for (const cb of this.statusListeners) cb(status)
  }
}
