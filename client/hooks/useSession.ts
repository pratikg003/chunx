import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { SignalingClient } from '@/lib/signalingClient'
import { SessionConnection, type ConnectionStatus } from '@/lib/sessionConnection'
import { SIGNALING_URL } from '@/lib/config'
import { createPeerManager, type PeerInfo } from '@/lib/peerManager'
import { fromDataChannel } from '@/lib/swarm/channel'
import { BroadcastSession, type BroadcastView } from '@/lib/swarm/session'
import type { ExportHandle } from '@/lib/chunkStore'

/** How often the broadcast view is re-rendered at most. */
const VIEW_THROTTLE_MS = 100

type SaveFilePicker = (opts: { suggestedName?: string }) => Promise<ExportHandle>

function savePicker(): SaveFilePicker | null {
  if (typeof window === 'undefined') return null
  const picker = (window as unknown as { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker
  return typeof picker === 'function' ? picker.bind(window) : null
}

const noSubscribe = () => () => {}

export type SessionError = { kind: 'not-found' } | { kind: 'full'; max: number } | { kind: 'rate-limited'; retryAfterMs: number }

const EMPTY_VIEW: BroadcastView = { selfId: null, lockHolder: null, denied: null, removed: [], discarded: null, transfer: null }

/**
 * Joins session `code` and runs everything below the UI: signaling, the
 * full-mesh PeerManager, and the BroadcastSession that sends and receives
 * files over it.
 */
export function useSession(code: string | undefined) {
  const [selfId, setSelfId] = useState<string | null>(null)
  const [peers, setPeers] = useState<PeerInfo[]>([])
  const [view, setView] = useState<BroadcastView>(EMPTY_VIEW)
  const [error, setError] = useState<SessionError | null>(null)
  const [connection, setConnection] = useState<ConnectionStatus>('connecting')
  // Bumped to join the session again from scratch, as a new member.
  const [generation, setGeneration] = useState(0)
  // False while server-rendering; never changes after that.
  const canSave = useSyncExternalStore(noSubscribe, () => savePicker() !== null, () => false)
  const teardownRef = useRef<(() => void) | null>(null)
  const restartRef = useRef(() => {})
  const broadcastRef = useRef<BroadcastSession | null>(null)
  const managerRef = useRef<ReturnType<typeof createPeerManager> | null>(null)

  useEffect(() => {
    if (!code) return

    const socket = new SignalingClient(SIGNALING_URL)
    // `broadcast` is created below; the connection only asks it on reconnect.
    const signaling = new SessionConnection({ code, client: socket, holding: () => broadcast.isBroadcasting() })
    const manager = createPeerManager(signaling)
    const broadcast = new BroadcastSession({
      sendSignal: (msg) => signaling.send(msg),
      dropPeer: (peerId, reason) => manager.drop(peerId, reason),
      autoDownload: savePicker() === null,
    })
    broadcastRef.current = broadcast
    managerRef.current = manager
    const offStatus = signaling.onStatus((status) => {
      setConnection(status)
      // Out of the session (away past the server's grace period). With
      // nothing to lose, join again at once as a new member; otherwise the
      // page offers to.
      if (status === 'lost' && !broadcast.getView().transfer) restartRef.current()
    })

    // Progress changes per chunk; render at most every VIEW_THROTTLE_MS.
    let timer: ReturnType<typeof setTimeout> | null = null
    const offView = broadcast.onChange(() => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        setView(broadcast.getView())
      }, VIEW_THROTTLE_MS)
    })

    manager.onChange((list) => {
      setPeers(list)
      setSelfId(manager.getSelfId())
    })
    manager.onPeerConnected((peerId, link) => {
      const dc = link.getDataChannel()
      if (!dc) return
      link.onMessage((msg) => broadcast.handleMessage(peerId, msg))
      broadcast.addPeer(peerId, fromDataChannel(dc))
    })
    manager.onPeerLeft((peerId) => broadcast.removePeer(peerId))

    const unsub = signaling.onMessage((msg) => {
      if (msg.type === 'SESSION_NOT_FOUND') setError({ kind: 'not-found' })
      else if (msg.type === 'SESSION_FULL') setError({ kind: 'full', max: msg.max })
      else if (msg.type === 'RATE_LIMITED') setError({ kind: 'rate-limited', retryAfterMs: msg.retryAfterMs })
      else broadcast.handleSignal(msg)
    })

    // Every member joins the same way (SessionConnection sends JOIN_SESSION
    // when the socket opens); the PeerManager connects to the others.

    // For the e2e tests: counters and view of the current broadcast. The check
    // is written out here so that normal production builds drop this code.
    if (process.env.NODE_ENV !== 'production' || process.env.NEXT_PUBLIC_E2E_HOOKS === '1') {
      const w = window as unknown as { __broadcast?: BroadcastSession; __signaling?: SessionConnection }
      w.__broadcast = broadcast
      w.__signaling = signaling
    }

    let done = false
    const teardown = () => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      offView()
      offStatus()
      unsub()
      broadcast.destroy()
      manager.destroy()
      signaling.close()
    }
    teardownRef.current = teardown
    return teardown
  }, [code, generation])

  /** Forget this membership's state and join again as a new member. */
  const restart = () => {
    teardownRef.current?.()
    setSelfId(null)
    setPeers([])
    setView(EMPTY_VIEW)
    setConnection('connecting')
    setGeneration((g) => g + 1)
  }
  useEffect(() => {
    restartRef.current = restart
  })

  /** Pick where to save the incoming file. Must run inside a click handler. */
  async function pickSaveLocation() {
    const picker = savePicker()
    const t = view.transfer
    if (!picker || t?.role !== 'receive') return
    try {
      broadcastRef.current?.setSaveHandle(await picker({ suggestedName: t.fileName }))
    } catch (err) {
      if ((err as Error).name !== 'AbortError') console.error('Save picker failed:', err)
    }
  }

  return {
    selfId,
    peers,
    view,
    error,
    /** A save picker exists here; otherwise files download automatically. */
    canSave,
    startBroadcast: (file: File) => broadcastRef.current?.startBroadcast(file),
    cancel: () => broadcastRef.current?.cancel(),
    decline: () => broadcastRef.current?.decline(),
    pickSaveLocation,
    /**
     * Cut our connection to a peer whose verification code didn't match. It
     * leaves our broadcasts and swarm at once (PeerManager reports it gone,
     * BroadcastSession removes it) and stays listed as disconnected.
     */
    dropPeer: (peerId: string) => managerRef.current?.drop(peerId, 'verification codes did not match'),
    /** The signaling connection, for the connection banner. */
    connection,
    /** Join again as a new member, after the server let us go (`connection === 'lost'`). */
    rejoin: restart,
    /** Close every connection and the signaling socket. */
    leave: () => teardownRef.current?.(),
  }
}
