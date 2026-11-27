import type { PeerInfo } from '@/lib/peerManager'
import { peerName, shortId } from '@/lib/peerName'

export type VerifyStatus = 'unverified' | 'matched' | 'mismatched'

interface Props {
  selfId: string | null
  peers: PeerInfo[]
  verify: Record<string, VerifyStatus>
  onVerifyChange: (peerId: string, status: VerifyStatus) => void
  /** Leave the session (offered when a code doesn't match). */
  onDisconnect: () => void
}

const STATE_LABEL: Record<PeerInfo['state'], string> = {
  connecting: 'Connecting…',
  connected: 'Connected',
  failed: 'Connection failed',
}

const STATE_DOT: Record<PeerInfo['state'], string> = {
  connecting: 'bg-amber-400 animate-pulse',
  connected: 'bg-green-500',
  failed: 'bg-red-500',
}

/**
 * Every other member of the session, with its connection state and the
 * verification code of our connection to it (see lib/verification.ts).
 */
export function PeerList({ selfId, peers, verify, onVerifyChange, onDisconnect }: Props) {
  const anyUnverified = peers.some(
    (p) => p.state === 'connected' && Array.isArray(p.code) && (verify[p.peerId] ?? 'unverified') === 'unverified'
  )

  return (
    <section className="mb-8">
      <div className="flex items-baseline justify-between mb-3">
        <h2 className="text-xs font-medium uppercase tracking-wider text-neutral-400">Peers ({peers.length})</h2>
        {selfId && (
          <p data-testid="self-peer" data-peer-id={selfId} className="text-xs text-neutral-500">
            You are <span className="text-neutral-300 font-medium">{peerName(selfId)}</span>{' '}
            <span className="font-mono">{shortId(selfId)}</span>
          </p>
        )}
      </div>

      {anyUnverified && (
        <p className="mb-3 text-sm text-neutral-400">
          Each connection has its own four-word code. Check with that person that they see the same words, over a call or
          in person. It&apos;s optional, but worth doing for sensitive files or on an untrusted network: different words
          mean someone may be intercepting the connection.
        </p>
      )}

      <ul className="space-y-2">
        {peers.map((peer) => (
          <PeerRow
            key={peer.peerId}
            peer={peer}
            status={verify[peer.peerId] ?? 'unverified'}
            onStatusChange={(s) => onVerifyChange(peer.peerId, s)}
            onDisconnect={onDisconnect}
          />
        ))}
      </ul>
    </section>
  )
}

interface RowProps {
  peer: PeerInfo
  status: VerifyStatus
  onStatusChange: (status: VerifyStatus) => void
  onDisconnect: () => void
}

function PeerRow({ peer, status, onStatusChange, onDisconnect }: RowProps) {
  const border =
    status === 'mismatched' ? 'border-red-900/50 bg-red-950/30'
      : status === 'matched' ? 'border-green-900/40 bg-neutral-800/40'
        : 'border-neutral-700/50 bg-neutral-800/40'

  return (
    <li
      data-testid="peer-row"
      data-peer-id={peer.peerId}
      data-state={peer.state}
      className={`p-4 border rounded-xl ${border}`}
    >
      <div className="flex items-center justify-between gap-3">
        <p className="text-white font-medium truncate">
          {peerName(peer.peerId)} <span className="font-mono text-xs text-neutral-500">{shortId(peer.peerId)}</span>
        </p>
        <p className="flex items-center gap-2 text-xs text-neutral-400 shrink-0">
          <span className={`w-2 h-2 rounded-full ${STATE_DOT[peer.state]}`} />
          {STATE_LABEL[peer.state]}
        </p>
      </div>

      {peer.state === 'connected' && <Code peer={peer} status={status} onStatusChange={onStatusChange} onDisconnect={onDisconnect} />}
    </li>
  )
}

function Code({ peer, status, onStatusChange, onDisconnect }: RowProps) {
  if (peer.code === null) return null
  if (peer.code === 'unavailable') {
    return <p className="mt-2 text-sm text-neutral-400">Verification code unavailable for this connection.</p>
  }

  const words = (
    <p
      data-testid="verification-code"
      className={`font-mono text-base sm:text-lg font-semibold text-white tracking-wide ${status === 'mismatched' ? 'opacity-60 line-through' : ''}`}
    >
      {peer.code.join(' ')}
    </p>
  )

  if (status === 'mismatched') {
    return (
      <div className="mt-2">
        {words}
        <p className="mt-2 text-red-400 font-semibold">The codes don&apos;t match</p>
        <p className="text-sm text-neutral-400 mb-3">
          Someone may be intercepting this connection. Sending is disabled. Disconnect and start a new session.
        </p>
        <div className="flex flex-col sm:flex-row gap-2">
          <button
            onClick={onDisconnect}
            className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg text-sm font-medium transition-colors"
          >
            Disconnect
          </button>
          <button
            onClick={() => onStatusChange('unverified')}
            className="px-4 py-2 text-sm text-neutral-400 hover:text-white transition-colors"
          >
            I tapped this by mistake
          </button>
        </div>
      </div>
    )
  }

  if (status === 'matched') {
    return (
      <div className="mt-2">
        {words}
        <p className="mt-1 text-xs font-medium uppercase tracking-wider text-green-400">✓ Verified: codes match</p>
      </div>
    )
  }

  return (
    <div className="mt-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
      {words}
      <div className="flex gap-2 shrink-0">
        <button
          onClick={() => onStatusChange('matched')}
          className="px-3 py-1.5 bg-green-600/80 hover:bg-green-600 text-white rounded-lg text-sm font-medium transition-colors"
        >
          Codes match
        </button>
        <button
          onClick={() => onStatusChange('mismatched')}
          className="px-3 py-1.5 bg-neutral-700 hover:bg-neutral-600 text-white rounded-lg text-sm font-medium transition-colors"
        >
          They don&apos;t match
        </button>
      </div>
    </div>
  )
}
