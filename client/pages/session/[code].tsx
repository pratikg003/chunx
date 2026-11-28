import { useState } from 'react'
import { useRouter } from 'next/router'
import { SearchX, Users } from 'lucide-react'
import { useSession, type SessionError } from '@/hooks/useSession'
import { BroadcastPanel } from '@/components/BroadcastPanel'
import { PeerList, VerifyStatus } from '@/components/PeerList'

export default function SessionPage() {
    const router = useRouter()
    const code = router.query.code as string | undefined
    const session = useSession(code)
    const { selfId, peers, view: broadcast, error } = session
    const [verify, setVerify] = useState<Record<string, VerifyStatus>>({})
    const [copied, setCopied] = useState(false)

    function handleCopy() {
        if (!code) return
        navigator.clipboard.writeText(code.toUpperCase())
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
    }

    const view = peers.some(p => p.state === 'connected') ? 'connected' : peers.some(p => p.state === 'connecting') ? 'negotiating' : 'waiting'
    const anyMismatch = Object.values(verify).includes('mismatched')

    // -------------------------------------------------------------------------
    // Render
    // -------------------------------------------------------------------------

    return (
        <main className="w-full max-w-150 mx-auto p-4 sm:p-8 relative z-20">
            <button
                onClick={() => {
                    session.leave()
                    router.push('/')
                }}
                className="mb-6 px-4 py-2 text-sm font-medium text-white bg-neutral-800 hover:bg-neutral-700 rounded-lg transition-colors"
            >
                ← Back to Home
            </button>
            <div
                className="relative rounded-3xl p-px overflow-hidden shadow-2xl animate-shimmer"
                style={{
                    backgroundImage: "linear-gradient(135deg, rgba(255,255,255,0.08), rgba(99,179,237,0.2), rgba(255,255,255,0.04))",
                    backgroundSize: "200% 200%"
                }}
            >
                <div className="relative z-10 bg-neutral-900/70 backdrop-blur-2xl rounded-[calc(1.5rem-1px)] p-6 sm:p-10 flex flex-col w-full h-full">
                    {error ? <JoinError error={error} code={code} /> : <>

                        {/* Header Section */}
                        <div className="mb-10 text-center">
                            <h1 className="text-3xl font-bold text-white mb-2 tracking-tight flex items-center justify-center gap-3">
                                Session:
                                <button
                                    onClick={handleCopy}
                                    className="px-3 py-1 bg-neutral-800 hover:bg-neutral-700 rounded-lg transition-colors font-mono tracking-wider cursor-pointer select-none"
                                    title="Click to copy"
                                >
                                    {code?.toUpperCase()}
                                </button>
                            </h1>

                            {copied && (
                                <p className="text-green-400 text-sm mt-1">Copied!</p>
                            )}

                            {view === 'waiting' && (
                                <p className="text-neutral-400 font-medium">
                                    Share this code with the people you want to send to
                                </p>
                            )}
                        </div>

                        {/* Waiting State */}
                        {view === 'waiting' && (
                            <div className="mb-8 p-10 bg-primary/10 border border-primary/20 rounded-2xl text-center">
                                <p className="text-5xl font-extrabold tracking-[0.25em] text-primary mb-4 drop-shadow-[0_0_15px_rgba(37,99,235,0.4)]">
                                    {code?.toUpperCase()}
                                </p>
                                <p className="text-neutral-400 font-medium">
                                    Waiting for others to join...
                                </p>
                                {/* Simple pulse dot */}
                                <div className="mt-8 flex justify-center">
                                    <span className="relative flex h-4 w-4">
                                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75"></span>
                                        <span className="relative inline-flex rounded-full h-4 w-4 bg-primary"></span>
                                    </span>
                                </div>
                            </div>
                        )}

                        {/* Negotiating / Connecting State */}
                        {view === 'negotiating' && (
                            <div className="mb-8 p-10 text-center text-neutral-400">
                                <div className="w-12 h-12 border border-t-primary rounded-full mx-auto mb-6 animate-spin" />
                                <p className="text-lg font-medium">Connecting to peers...</p>
                                <p className="text-sm mt-2">Establishing secure P2P connections</p>
                            </div>
                        )}

                        {view === 'connected' && (
                            <div className="mb-8 p-4 bg-green-500/10 border border-green-500/20 rounded-xl flex items-center justify-center space-x-2">
                                <div className="w-2 h-2 rounded-full bg-green-500 animate-pulse" />
                                <p className="text-green-400 text-sm font-medium">
                                    Securely connected via WebRTC
                                </p>
                            </div>
                        )}

                        {peers.length > 0 && (
                            <PeerList
                                selfId={selfId}
                                peers={peers}
                                broadcast={broadcast}
                                verify={verify}
                                onVerifyChange={(peerId, status) => setVerify(prev => ({ ...prev, [peerId]: status }))}
                                onDisconnect={() => {
                                    session.leave()
                                    router.push('/')
                                }}
                            />
                        )}

                        {view === 'connected' && (
                            <BroadcastPanel
                                view={broadcast}
                                sendDisabled={anyMismatch}
                                canSave={session.canSave}
                                onFile={session.startBroadcast}
                                onCancel={session.cancel}
                                onDecline={session.decline}
                                onSave={session.pickSaveLocation}
                            />
                        )}
                    </>}
                </div>
            </div>
        </main>
    )
}

/** Joining failed: there is no session to show. */
function JoinError({ error, code }: { error: SessionError; code: string | undefined }) {
    const full = error.kind === 'full'
    const Icon = full ? Users : SearchX
    return (
        <div data-testid="join-error" data-kind={error.kind} className="py-6 text-center">
            <div className="mx-auto mb-6 w-14 h-14 rounded-full bg-amber-500/10 border border-amber-500/20 flex items-center justify-center">
                <Icon className="w-7 h-7 text-amber-400" />
            </div>
            <h1 className="text-2xl font-bold text-white mb-3">{full ? 'This session is full' : 'Session not found'}</h1>
            <p className="text-neutral-400">
                {full ? (
                    <>
                        Session <span className="font-mono text-neutral-200">{code?.toUpperCase()}</span> already has {error.max}{' '}
                        people in it, the most one session can hold. Ask someone to leave, or start a new session.
                    </>
                ) : (
                    <>
                        No session uses the code <span className="font-mono text-neutral-200">{code?.toUpperCase()}</span>. Check the
                        code; a session also expires a minute after everyone has left it.
                    </>
                )}
            </p>
        </div>
    )
}
