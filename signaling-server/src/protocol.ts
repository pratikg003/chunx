// Signaling protocol: the single definition of every message exchanged over
// the signaling WebSocket. See docs/specs/protocol.md.
//
// The client imports this file type-only (`import type` via the `@signaling/*`
// tsconfig path), so it must contain types only and import nothing.

// Messages CLIENT ----> SERVER
export type ClientMessage =
    | { type: 'CREATE_SESSION' }
    | { type: 'JOIN_SESSION'; code: string }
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
    // Reply to JOIN_SESSION: your peerId, the other members, and who holds the broadcast lock.
    | { type: 'JOINED'; peerId: string; peers: string[]; broadcastHolder: string | null }
    | { type: 'PEER_JOINED'; peerId: string }
    | { type: 'PEER_LEFT'; peerId: string }
    | { type: 'SESSION_NOT_FOUND' }
    | { type: 'SESSION_FULL'; max: number }
    | { type: 'OFFER'; from: string; sdp: RTCSessionDescriptionInit }
    | { type: 'ANSWER'; from: string; sdp: RTCSessionDescriptionInit }
    | { type: 'ICE_CANDIDATE'; from: string; candidate: RTCIceCandidateInit }
    | { type: 'BROADCAST_GRANTED' }
    | { type: 'BROADCAST_DENIED'; holder: string }
    // Sent to every member whenever the lock holder changes.
    | { type: 'BROADCAST_STATE'; holder: string | null }
    | { type: 'PING' }; // Heartbeat request
