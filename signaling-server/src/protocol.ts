// Signaling protocol: the single definition of every message exchanged over
// the signaling WebSocket. See docs/specs/protocol.md.
//
// The client imports this file type-only (`import type` via the `@signaling/*`
// tsconfig path), so it must contain types only and import nothing.

// Messages CLIENT ----> SERVER
export type ClientMessage =
    | { type: 'CREATE_SESSION' }
    | { type: 'JOIN_SESSION'; code: string }
    | { type: 'OFFER'; sdp: RTCSessionDescriptionInit }
    | { type: 'ANSWER'; sdp: RTCSessionDescriptionInit }
    | { type: 'ICE_CANDIDATE'; candidate: RTCIceCandidateInit }
    | { type: 'PONG' }; // Heartbeat response

// Messages SERVER ----> CLIENT
export type ServerMessage =
    | { type: 'SESSION_CREATED'; code: string }
    | { type: 'SESSION_JOINED'; code: string }
    | { type: 'PEER_JOINED' } // To notify user-A
    | { type: 'SESSION_NOT_FOUND' }
    | { type: 'SESSION_FULL' }
    | { type: 'OFFER'; sdp: RTCSessionDescriptionInit }
    | { type: 'ANSWER'; sdp: RTCSessionDescriptionInit }
    | { type: 'ICE_CANDIDATE'; candidate: RTCIceCandidateInit }
    | { type: 'PEER_DISCONNECTED' }
    | { type: 'PING' }; // Heartbeat request
