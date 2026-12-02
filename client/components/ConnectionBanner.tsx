import { RefreshCw, WifiOff } from 'lucide-react'
import type { ConnectionStatus } from '@/lib/sessionConnection'

interface Props {
  status: ConnectionStatus
  onRejoin: () => void
}

/**
 * The signaling connection, when it isn't fine. Peer-to-peer links don't
 * need it, so a transfer already running carries on meanwhile.
 */
export function ConnectionBanner({ status, onRejoin }: Props) {
  if (status === 'connected' || status === 'closed') return null
  if (status === 'connecting') return null // the page shows its own waiting state

  const lost = status === 'lost'
  const Icon = status === 'reconnecting' ? RefreshCw : WifiOff
  return (
    <div
      data-testid="connection-banner"
      data-state={status}
      role="status"
      className="mb-6 p-4 bg-amber-500/10 border border-amber-500/20 rounded-xl flex items-start gap-3 text-sm"
    >
      <Icon className={`w-5 h-5 mt-0.5 shrink-0 text-amber-400 ${status === 'reconnecting' ? 'animate-spin' : ''}`} />
      <div className="flex-1">
        <p className="font-medium text-amber-300">
          {status === 'reconnecting' && 'Reconnecting to the server…'}
          {status === 'unreachable' && "Can't reach the server. Still trying…"}
          {lost && 'You were disconnected from the session'}
        </p>
        <p className="text-neutral-400 mt-1">
          {lost
            ? 'You were away too long, so the others no longer see you. A file you received can still be saved here. Rejoin to send or receive again.'
            : 'Transfers already running carry on. New people can’t connect, and you can’t start a broadcast, until it’s back.'}
        </p>
      </div>
      {lost && (
        <button
          onClick={onRejoin}
          className="px-3 py-1.5 font-medium text-white bg-neutral-800 hover:bg-neutral-700 rounded-lg transition-colors shrink-0"
        >
          Rejoin
        </button>
      )}
    </div>
  )
}
