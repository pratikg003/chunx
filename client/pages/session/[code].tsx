import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/router'
import { Clock, SearchX, Users } from 'lucide-react'
import { useSession, type SessionError } from '@/hooks/useSession'
import { BroadcastPanel } from '@/components/BroadcastPanel'
import { ConnectionBanner } from '@/components/ConnectionBanner'
import { Modal } from '@/components/Modal'
import { PeerList, VerifyStatus } from '@/components/PeerList'
import { leaveWarning } from '@/lib/leaveWarning'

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
    // Leaving: ask first while it would lose a file or strand the receivers
    // -------------------------------------------------------------------------

    const warning = leaveWarning(broadcast)
    const mustAsk = warning !== null
    const warningRef = useRef(warning)
    useEffect(() => {
        warningRef.current = warning
    }, [warning])
    // Leaving, or rejoining as a new member (which drops the current transfer too).
    const [confirm, setConfirm] = useState<{ message: string; action: 'leave' | 'rejoin' } | null>(null)

    function leaveNow() {
        setConfirm(null)
        session.leave()
        router.push('/')
    }

    function rejoinNow() {
        setConfirm(null)
        setVerify({})
        session.rejoin()
    }

    function requestLeave() {
        if (warning) setConfirm({ message: warning, action: 'leave' })
        else leaveNow()
    }

    function requestRejoin() {
        if (warning) setConfirm({ message: warning, action: 'rejoin' })
        else rejoinNow()
    }

    // Closing or reloading the tab: the browser's own prompt.
    useEffect(() => {
        if (!mustAsk) return
        const onBeforeUnload = (e: BeforeUnloadEvent) => {
            e.preventDefault()
            e.returnValue = ''
        }
        window.addEventListener('beforeunload', onBeforeUnload)
        return () => window.removeEventListener('beforeunload', onBeforeUnload)
    }, [mustAsk])

    // The browser's Back button: the URL has already changed when Next sees
    // it, so step forward again (ignoring that pop too) and ask in the page.
    useEffect(() => {
        if (!mustAsk) return
        let undoing = false
        router.beforePopState(() => {
            if (undoing) {
                undoing = false
                return false
            }
            undoing = true
            window.history.go(1)
            if (warningRef.current) setConfirm({ message: warningRef.current, action: 'leave' })
            return false
        })
        return () => router.beforePopState(() => true)
    }, [mustAsk, router])

    // -------------------------------------------------------------------------
    // Render
    // -------------------------------------------------------------------------

    return (
        <main className="w-full max-w-150 mx-auto p-4 sm:p-8 relative z-20">
            <button
                onClick={requestLeave}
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
                        <ConnectionBanner status={session.connection} onRejoin={requestRejoin} />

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
                                onVerifyChange={(peerId, status) => {
                                    setVerify(prev => ({ ...prev, [peerId]: status }))
                                    // Someone may be in the middle: cut that link for good.
                                    if (status === 'mismatched') session.dropPeer(peerId)
                                }}
                                onLeave={requestLeave}
                            />
                        )}

                        {(view === 'connected' || broadcast.transfer) && (
                            <BroadcastPanel
                                view={broadcast}
                                connected={view === 'connected'}
                                sendDisabled={anyMismatch || session.connection !== 'connected'}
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
            {confirm && (
                <Modal
                    title={confirm.action === 'leave' ? 'Leave this session?' : 'Rejoin this session?'}
                    message={confirm.action === 'leave' ? confirm.message : `${confirm.message} Rejoining starts over as a new member.`}
                    onClose={() => setConfirm(null)}
                    onConfirm={confirm.action === 'leave' ? leaveNow : rejoinNow}
                    cancelLabel={confirm.action === 'leave' ? 'Stay' : 'Not now'}
                    confirmLabel={confirm.action === 'leave' ? 'Leave anyway' : 'Rejoin anyway'}
                />
            )}
        </main>
    )
}

/** Joining failed: there is no session to show. */
function JoinError({ error, code }: { error: SessionError; code: string | undefined }) {
    const Icon = error.kind === 'full' ? Users : error.kind === 'rate-limited' ? Clock : SearchX
    const shown = <span className="font-mono text-neutral-200">{code?.toUpperCase()}</span>
    const title = error.kind === 'full' ? 'This session is full' : error.kind === 'rate-limited' ? 'Too many attempts' : 'Session not found'
    return (
        <div data-testid="join-error" data-kind={error.kind} className="py-6 text-center">
            <div className="mx-auto mb-6 w-14 h-14 rounded-full bg-amber-500/10 border border-amber-500/20 flex items-center justify-center">
                <Icon className="w-7 h-7 text-amber-400" />
            </div>
            <h1 className="text-2xl font-bold text-white mb-3">{title}</h1>
            <p className="text-neutral-400">
                {error.kind === 'full' ? (
                    <>
                        Session {shown} already has {error.max} people in it, the most one session can hold. Ask someone to
                        leave, or start a new session.
                    </>
                ) : error.kind === 'rate-limited' ? (
                    <>
                        The server is turning away joins from your network for now, after too many attempts or codes that
                        didn&apos;t exist. Wait {Math.ceil(error.retryAfterMs / 1000)} seconds, then reload this page.
                    </>
                ) : (
                    <>
                        No session uses the code {shown}. Check the code; a session also expires a minute after everyone
                        has left it.
                    </>
                )}
            </p>
        </div>
    )
}
