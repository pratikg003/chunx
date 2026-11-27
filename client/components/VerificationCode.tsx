export type VerifyStatus = 'unverified' | 'matched' | 'mismatched'

interface Props {
  /** The code words, `null` while computing, or `'unavailable'` if the fingerprints couldn't be read. */
  words: string[] | null | 'unavailable'
  status: VerifyStatus
  onStatusChange: (status: VerifyStatus) => void
  onDisconnect: () => void
}

/**
 * Shows the connection verification code (see lib/verification.ts) and lets
 * the user record whether it matches what their peer sees.
 */
export function VerificationCode({ words, status, onStatusChange, onDisconnect }: Props) {
  if (words === null) return null

  if (words === 'unavailable') {
    return (
      <div className="mb-8 p-4 bg-neutral-800/40 border border-neutral-700/50 rounded-xl text-center text-sm text-neutral-400">
        Verification code unavailable for this connection.
      </div>
    )
  }

  const code = (
    <p
      data-testid="verification-code"
      className="font-mono text-lg sm:text-xl font-semibold text-white tracking-wide text-center"
    >
      {words.join(' ')}
    </p>
  )

  if (status === 'mismatched') {
    return (
      <div className="mb-8 p-5 bg-red-950/30 border border-red-900/50 rounded-xl text-center">
        <p className="text-xs font-medium uppercase tracking-wider text-red-400 mb-2">Verification code</p>
        <div className="mb-3 opacity-60 line-through">{code}</div>
        <p className="text-red-400 font-semibold mb-1">The codes don&apos;t match</p>
        <p className="text-sm text-neutral-400 mb-5">
          Someone may be intercepting this connection. Sending is disabled. Disconnect and start a new session.
        </p>
        <div className="flex flex-col sm:flex-row gap-2 justify-center">
          <button
            onClick={onDisconnect}
            className="px-5 py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg font-medium transition-colors"
          >
            Disconnect
          </button>
          <button
            onClick={() => onStatusChange('unverified')}
            className="px-5 py-2 text-sm text-neutral-400 hover:text-white transition-colors"
          >
            I tapped this by mistake
          </button>
        </div>
      </div>
    )
  }

  if (status === 'matched') {
    return (
      <div className="mb-8 p-4 bg-neutral-800/40 border border-green-900/40 rounded-xl">
        <p className="text-xs font-medium uppercase tracking-wider text-green-400 mb-2 text-center">
          ✓ Verified: codes match
        </p>
        {code}
      </div>
    )
  }

  return (
    <div className="mb-8 p-5 bg-neutral-800/40 border border-neutral-700/50 rounded-xl">
      <p className="text-xs font-medium uppercase tracking-wider text-neutral-400 mb-2 text-center">Verification code</p>
      {code}
      <p className="mt-3 text-sm text-neutral-400 text-center">
        Check that your peer sees the same four words, over a call or in person. It&apos;s optional, but worth doing
        for sensitive files or on an untrusted network: different words mean someone may be intercepting the
        connection.
      </p>
      <div className="mt-4 flex flex-col sm:flex-row gap-2 justify-center">
        <button
          onClick={() => onStatusChange('matched')}
          className="px-5 py-2 bg-green-600/80 hover:bg-green-600 text-white rounded-lg text-sm font-medium transition-colors"
        >
          Codes match
        </button>
        <button
          onClick={() => onStatusChange('mismatched')}
          className="px-5 py-2 bg-neutral-700 hover:bg-neutral-600 text-white rounded-lg text-sm font-medium transition-colors"
        >
          They don&apos;t match
        </button>
      </div>
    </div>
  )
}
