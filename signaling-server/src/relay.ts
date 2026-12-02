import { WebSocket } from "ws";
import {
    canCreateSession,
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
import { CREATE_LIMIT, FAILED_JOIN_LIMIT, JOIN_LIMIT, MAX_PEERS, MESSAGE_BURST, MESSAGE_RATE, SESSION_TTL_MS } from "./config";
import { Bucket, RateLimiter } from "./rateLimit";

/** Per-IP limits on creating and joining sessions (see config.ts). */
const limits = {
    create: new RateLimiter(CREATE_LIMIT),
    join: new RateLimiter(JOIN_LIMIT),
    failed: new RateLimiter(FAILED_JOIN_LIMIT),
};

/** Each socket's message budget. */
const messageBuckets = new WeakMap<WebSocket, Bucket>();

/** Forgets every rate limit, for tests. */
export function resetLimits() {
    for (const limiter of Object.values(limits)) limiter.reset();
}

/** Close code for a socket that sent too many messages (policy violation). */
export const TOO_MANY_MESSAGES = 1008;

function rateLimited(ws: WebSocket, retryAfterMs: number) {
    send(ws, { type: 'RATE_LIMITED', retryAfterMs: Math.max(1000, Math.ceil(retryAfterMs / 1000) * 1000) });
}

/**
 * One message from `ws`. `ip` is the client's address (index.ts works it
 * out); the create and join limits are kept per address.
 */
export function handleMessage(ws: WebSocket, raw: string, ip = 'local') {
    if (ws.readyState !== ws.OPEN) return;
    let bucket = messageBuckets.get(ws);
    if (!bucket) {
        bucket = new Bucket(MESSAGE_BURST, 1000 / MESSAGE_RATE, Date.now());
        messageBuckets.set(ws, bucket);
    }
    if (!bucket.take(Date.now())) {
        // A flood: like a dropped connection, the member keeps its place for a grace period.
        ws.close(TOO_MANY_MESSAGES, 'Too many messages');
        return;
    }

    let message: ClientMessage;
    try {
        message = JSON.parse(raw) as ClientMessage;
    } catch {
        return;
    }
    if (!message || typeof message !== 'object') return;

    switch (message.type) {
        case 'CREATE_SESSION': {
            if (!limits.create.take(ip)) {
                rateLimited(ws, limits.create.retryAfter(ip));
            } else if (!canCreateSession()) {
                rateLimited(ws, SESSION_TTL_MS); // empty sessions expire within this
            } else {
                // The creator does not join; it sends JOIN_SESSION like everyone else.
                send(ws, { type: 'SESSION_CREATED', code: createSession() });
            }
            break;
        }

        case 'JOIN_SESSION': {
            if (getMembership(ws)) break; // already a member: ignored, and not charged
            // Out of failed joins: refused even for a real code, so a guesser learns nothing.
            if (!limits.failed.has(ip) || !limits.join.take(ip)) {
                rateLimited(ws, Math.max(limits.failed.retryAfter(ip), limits.join.retryAfter(ip)));
                break;
            }
            const result = joinSession(ws, message.code);
            if (result.status === 'not_found') {
                limits.failed.take(ip);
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
            if (getMembership(ws)) break;
            if (!limits.failed.has(ip)) {
                rateLimited(ws, limits.failed.retryAfter(ip));
                break;
            }
            // A plain resume is free; a restore counts as a join.
            const result = resumeSession(ws, message, () => limits.join.take(ip));
            if (result.status === 'limited') {
                rateLimited(ws, limits.join.has(ip) ? SESSION_TTL_MS : limits.join.retryAfter(ip));
            } else if (result.status === 'failed') {
                limits.failed.take(ip);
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
