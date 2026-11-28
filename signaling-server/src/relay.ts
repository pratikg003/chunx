import { WebSocket } from "ws";
import {
    claimBroadcast,
    createSession,
    getAllPeers,
    getMembership,
    getOtherPeers,
    getPeer,
    joinSession,
    releaseBroadcast,
    removePeer,
} from "./sessionManager";
import type { ClientMessage, ServerMessage } from "./protocol";
import { send } from "./send";
import { MAX_PEERS } from "./config";

function sendAll(sockets: WebSocket[], message: ServerMessage) {
    for (const ws of sockets) send(ws, message);
}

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
                    peers: result.peers,
                    broadcastHolder: result.broadcastHolder,
                });
                sendAll(getOtherPeers(ws), { type: 'PEER_JOINED', peerId: result.peerId });
            }
            // 'already_joined' is ignored
            break;
        }

        // Routed to one member. The server never reads the SDP or ICE payload.
        case 'OFFER':
        case 'ANSWER':
        case 'ICE_CANDIDATE': {
            const from = getMembership(ws)?.peerId;
            if (!from || typeof message.to !== 'string') break;
            const target = getPeer(ws, message.to);
            if (!target) break; // unknown peer or ourselves: drop
            if (message.type === 'ICE_CANDIDATE') {
                send(target, { type: 'ICE_CANDIDATE', from, candidate: message.candidate });
            } else {
                send(target, { type: message.type, from, sdp: message.sdp });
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
                sendAll(getAllPeers(ws), { type: 'BROADCAST_STATE', holder: getMembership(ws)!.peerId });
            }
            break;
        }

        case 'BROADCAST_RELEASE': {
            if (releaseBroadcast(ws)) {
                sendAll(getAllPeers(ws), { type: 'BROADCAST_STATE', holder: null });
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

export function handleClose(ws: WebSocket) {
    const left = removePeer(ws);
    if (!left) return;
    sendAll(left.remaining, { type: 'PEER_LEFT', peerId: left.peerId });
    if (left.lockReleased) {
        sendAll(left.remaining, { type: 'BROADCAST_STATE', holder: null });
    }
}
