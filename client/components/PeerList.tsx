import { SHOW_VERIFICATION } from '@/lib/config'
import type { PeerInfo } from '@/lib/peerManager'
import { peerName, shortId } from '@/lib/peerName'
import type { BroadcastView, MemberProgress } from '@/lib/swarm/session'

export type VerifyStatus = 'unverified' | 'matched' | 'mismatched'

interface Props {
  selfId: string | null
  peers: PeerInfo[]
  /** For each peer's part in the current broadcast, and peers removed for bad data. */
  broadcast: BroadcastView
  verify: Record<string, VerifyStatus>
  onVerifyChange: (peerId: string, status: VerifyStatus) => void
  /** Leave the session (offered when a code doesn't match). */
  onLeave: () => void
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
export function PeerList({ selfId, peers, broadcast, verify, onVerifyChange, onLeave }: Props) {
  const members = liveMembers(broadcast)
  const anyUnverified = SHOW_VERIFICATION && peers.some(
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
            member={members.get(peer.peerId)}
            removed={broadcast.removed.includes(peer.peerId)}
            status={verify[peer.peerId] ?? 'unverified'}
            onStatusChange={(s) => onVerifyChange(peer.peerId, s)}
            onLeave={onLeave}
          />
        ))}
      </ul>
    </section>
  )
}

/** Each peer's part in the broadcast being received or sent, while it runs. */
function liveMembers(view: BroadcastView): Map<string, MemberProgress> {
  const t = view.transfer
  const live =
    t?.role === 'send' ? t.phase === 'sending' || t.phase === 'sent' : t?.phase === 'preparing' || t?.phase === 'receiving' || t?.phase === 'complete'
  return new Map(live ? t!.members.map((m) => [m.peerId, m]) : [])
}

interface CodeProps {
  peer: PeerInfo
  status: VerifyStatus
  onStatusChange: (status: VerifyStatus) => void
}

interface RowProps extends CodeProps {
  member: MemberProgress | undefined
  removed: boolean
  onLeave: () => void
}

function PeerRow({ peer, member, removed, status, onStatusChange, onLeave }: RowProps) {
  // Tapping "They don't match" drops the connection (useSession.dropPeer).
  const mismatched = status === 'mismatched'
  const label = mismatched ? 'Disconnected' : removed ? 'Removed' : STATE_LABEL[peer.state]

  const border =
    status === 'mismatched' ? 'border-red-900/50 bg-red-950/30'
      : status === 'matched' ? 'border-green-900/40 bg-neutral-800/40'
        : 'border-neutral-700/50 bg-neutral-800/40'

  return (
    <li
      data-testid="peer-row"
      data-peer-id={peer.peerId}
      data-state={peer.state}
      data-removed={removed || undefined}
      data-mismatched={mismatched || undefined}
      className={`p-4 border rounded-xl ${border}`}
    >
      <div className="flex items-center justify-between gap-3">
        <p className="text-white font-medium truncate">
          {peerName(peer.peerId)} <span className="font-mono text-xs text-neutral-500">{shortId(peer.peerId)}</span>
        </p>
        <p className="flex items-center gap-2 text-xs text-neutral-400 shrink-0">
          <span className={`w-2 h-2 rounded-full ${STATE_DOT[peer.state]}`} />
          {label}
        </p>
      </div>

      {mismatched ? <Mismatched peer={peer} onLeave={onLeave} />
        : SHOW_VERIFICATION && peer.state === 'connected' && <Code peer={peer} status={status} onStatusChange={onStatusChange} />}
      {peer.state === 'failed' && !mismatched && (removed ? (
        <p data-testid="peer-removed" className="mt-2 text-sm text-red-300">
          Disconnected for sending file data that failed its integrity check. Its bad chunks were thrown away and fetched
          again from others.
        </p>
      ) : (
        <p data-testid="peer-failed" className="mt-2 text-sm text-neutral-400">
          No direct connection to this peer. Chunx has no relay server, so some networks (strict firewalls, some mobile
          and corporate NATs) can&apos;t connect directly. The rest of the session carries on without them.
        </p>
      ))}
      {member && !removed && !mismatched && <MemberRow member={member} />}
    </li>
  )
}

/** This peer's progress in the current broadcast. */
function MemberRow({ member }: { member: MemberProgress }) {
  const pct = Math.floor(member.progress * 100)
  if (member.status === 'sending') {
    return (
      <p data-testid="peer-progress" data-status="sending" className="mt-3 text-xs font-medium text-blue-300">
        Broadcasting this file
      </p>
    )
  }
  const label = member.status === 'done' ? 'Has the whole file' : member.status === 'left' ? `Left at ${pct}%` : `${pct}% received`
  const bar = member.status === 'done' ? 'bg-green-500' : member.status === 'left' ? 'bg-neutral-600' : 'bg-blue-500'
  return (
    <div data-testid="peer-progress" data-status={member.status} className="mt-3 flex items-center gap-3">
      <div className="h-1.5 flex-1 bg-neutral-900 rounded-full overflow-hidden border border-neutral-800">
        <div className={`h-full transition-all duration-300 ease-out ${bar}`} style={{ width: `${member.progress * 100}%` }} />
      </div>
      <p className={`text-xs shrink-0 w-32 text-right ${member.status === 'left' ? 'text-neutral-500' : 'text-neutral-300'}`}>{label}</p>
    </div>
  )
}

/** We cut this connection because its code didn't match. */
function Mismatched({ peer, onLeave }: { peer: PeerInfo; onLeave: () => void }) {
  return (
    <div data-testid="peer-mismatched" className="mt-2">
      {Array.isArray(peer.code) && (
        <p className="font-mono text-base sm:text-lg font-semibold text-white tracking-wide opacity-60 line-through">
          {peer.code.join(' ')}
        </p>
      )}
      <p className="mt-2 text-red-400 font-semibold">The codes didn&apos;t match: disconnected</p>
      <p className="text-sm text-neutral-400 mb-3">
        Someone may be intercepting this connection, so it was closed: nothing more goes to or comes from it. Sending is
        disabled. Leave and start a new session.
      </p>
      <button
        onClick={onLeave}
        className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg text-sm font-medium transition-colors"
      >
        Leave session
      </button>
    </div>
  )
}

function Code({ peer, status, onStatusChange }: CodeProps) {
  if (peer.code === null) return null
  if (peer.code === 'unavailable') {
    return <p className="mt-2 text-sm text-neutral-400">Verification code unavailable for this connection.</p>
  }

  const words = (
    <p data-testid="verification-code" className="font-mono text-base sm:text-lg font-semibold text-white tracking-wide">
      {peer.code.join(' ')}
    </p>
  )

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
