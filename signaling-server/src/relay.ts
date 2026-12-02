import { WebSocket } from "ws";
import {
    claimBroadcast,
    createSession,
    detachPeer,
    getMembership,
    joinSession,
    releaseBroadcast,
    resumeSession,
    sendToAll,
    sendToOthers,
    sendToPeer,
} from "./sessionManager";
import type { ClientMessage } from "./protocol";
import { send } from "./send";
import { MAX_PEERS } from "./config";

export function handleMessage(ws: WebSocket, raw: string) {
    let message: ClientMessage;
    try {
        message = JSON.parse(raw) as ClientMessage;
    } catch {
        return;
    }
    if (!message || typeof message !== 'object') return;

    switch (message.type) {
        case 'CREATE_SESSION': {
            // The creator does not join; it sends JOIN_SESSION like everyone else.
            send(ws, { type: 'SESSION_CREATED', code: createSession() });
            break;
        }

        case 'JOIN_SESSION': {
            const result = joinSession(ws, message.code);
            if (result.status === 'not_found') {
                send(ws, { type: 'SESSION_NOT_FOUND' });
            } else if (result.status === 'full') {
                send(ws, { type: 'SESSION_FULL', max: MAX_PEERS });
            } else if (result.status === 'ok') {
                send(ws, {
                    type: 'JOINED',
                    peerId: result.peerId,
                    resumeToken: result.resumeToken,
                    peers: result.peers,
                    broadcastHolder: result.broadcastHolder,
                });
                sendToOthers(ws, { type: 'PEER_JOINED', peerId: result.peerId });
            }
            // 'already_joined' is ignored
            break;
        }

        case 'RESUME_SESSION': {
            const result = resumeSession(ws, message);
            if (result.status === 'failed') {
                send(ws, { type: 'RESUME_FAILED' });
            } else if (result.status === 'ok') {
                send(ws, { type: 'RESUMED', connect: result.connect });
                for (const queued of result.queued) send(ws, queued);
                if (result.lockTaken) {
                    sendToAll(ws, { type: 'BROADCAST_STATE', holder: getMembership(ws)!.peerId });
                }
            }
            break;
        }

        // Routed to one member. The server never reads the SDP or ICE payload.
        case 'OFFER':
        case 'ANSWER':
        case 'ICE_CANDIDATE': {
            const from = getMembership(ws)?.peerId;
            if (!from || typeof message.to !== 'string') break;
            // An unknown peer or ourselves: dropped.
            if (message.type === 'ICE_CANDIDATE') {
                sendToPeer(ws, message.to, { type: 'ICE_CANDIDATE', from, candidate: message.candidate });
            } else {
                sendToPeer(ws, message.to, { type: message.type, from, sdp: message.sdp });
            }
            break;
        }

        case 'BROADCAST_CLAIM': {
            const result = claimBroadcast(ws);
            if (!result) break;
            if (result.status === 'denied') {
                send(ws, { type: 'BROADCAST_DENIED', holder: result.holder });
                break;
            }
            send(ws, { type: 'BROADCAST_GRANTED' });
            if (result.changed) {
                sendToAll(ws, { type: 'BROADCAST_STATE', holder: getMembership(ws)!.peerId });
            }
            break;
        }

        case 'BROADCAST_RELEASE': {
            if (releaseBroadcast(ws)) {
                sendToAll(ws, { type: 'BROADCAST_STATE', holder: null });
            }
            break;
        }

        case 'PONG': {
            // reset the ping timer; handled in index.ts
            (ws as any)._isAlive = true;
            break;
        }
    }
}

/** Close codes for a socket closed on purpose: 1000 by the client, 1001 as its page went away. */
const LEAVING_CODES = new Set([1000, 1001]);

/**
 * A socket closed. A member that closed it on purpose leaves at once. Any
 * other close (1006 for a dropped connection, for instance) keeps its place
 * for GRACE_MS in case it resumes; the others get PEER_LEFT only after that.
 */
export function handleClose(ws: WebSocket, code?: number) {
    detachPeer(ws, code !== undefined && LEAVING_CODES.has(code));
}
