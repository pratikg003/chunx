// Signaling protocol: the single definition of every message exchanged over
// the signaling WebSocket. See docs/specs/protocol.md.
//
// The client imports this file type-only (`import type` via the `@signaling/*`
// tsconfig path), so it must contain types only and import nothing.

// Messages CLIENT ----> SERVER
export type ClientMessage =
    | { type: 'CREATE_SESSION' }
    | { type: 'JOIN_SESSION'; code: string }
    // Rebinds a new socket to a member whose socket closed (see GRACE_MS), or
    // recreates the session after a server restart. `holding`: the client is
    // broadcasting, so a recreated session gives it the lock back.
    | { type: 'RESUME_SESSION'; code: string; peerId: string; resumeToken: string; holding: boolean }
    // Routed to the member whose peerId is `to`; the server replaces `to` with `from`.
    | { type: 'OFFER'; to: string; sdp: RTCSessionDescriptionInit }
    | { type: 'ANSWER'; to: string; sdp: RTCSessionDescriptionInit }
    | { type: 'ICE_CANDIDATE'; to: string; candidate: RTCIceCandidateInit }
    // One-broadcast-at-a-time lock for the session.
    | { type: 'BROADCAST_CLAIM' }
    | { type: 'BROADCAST_RELEASE' }
    | { type: 'PONG' }; // Heartbeat response

// Messages SERVER ----> CLIENT
export type ServerMessage =
    | { type: 'SESSION_CREATED'; code: string }
    // Reply to JOIN_SESSION: your peerId, the secret that lets you resume it, the
    // other members, and who holds the broadcast lock.
    | { type: 'JOINED'; peerId: string; resumeToken: string; peers: string[]; broadcastHolder: string | null }
    // Reply to RESUME_SESSION. Messages held for you follow. `connect`: members
    // you must offer to (they joined a recreated session before you came back).
    | { type: 'RESUMED'; connect: string[] }
    | { type: 'RESUME_FAILED' }
    | { type: 'PEER_JOINED'; peerId: string }
    | { type: 'PEER_LEFT'; peerId: string }
    | { type: 'SESSION_NOT_FOUND' }
    | { type: 'SESSION_FULL'; max: number }
    // CREATE_SESSION, JOIN_SESSION or RESUME_SESSION refused: too many from
    // this address, or the server holds too many sessions. Nothing changed.
    | { type: 'RATE_LIMITED'; retryAfterMs: number }
    | { type: 'OFFER'; from: string; sdp: RTCSessionDescriptionInit }
    | { type: 'ANSWER'; from: string; sdp: RTCSessionDescriptionInit }
    | { type: 'ICE_CANDIDATE'; from: string; candidate: RTCIceCandidateInit }
    | { type: 'BROADCAST_GRANTED' }
    | { type: 'BROADCAST_DENIED'; holder: string }
    // Sent to every member whenever the lock holder changes.
    | { type: 'BROADCAST_STATE'; holder: string | null }
    | { type: 'PING' }; // Heartbeat request
