import { randomBytes } from "crypto";
import { WebSocket } from "ws";
import { MAX_PEERS, SESSION_TTL_MS } from "./config";

interface Session {
    code: string;
    peers: Map<string, WebSocket>; // peerId -> socket, at most MAX_PEERS
    broadcastHolder: string | null; // peerId holding the broadcast lock
    emptyTimer: ReturnType<typeof setTimeout> | null; // deletes the session while it has no members
}

interface Membership {
    code: string;
    peerId: string;
}

const sessions = new Map<string, Session>();
const memberships = new Map<WebSocket, Membership>(); // finds a socket's session and peerId

export type JoinResult =
    | { status: 'ok'; peerId: string; peers: string[]; broadcastHolder: string | null }
    | { status: 'not_found' | 'full' | 'already_joined' };

export type ClaimResult =
    | { status: 'granted'; changed: boolean }
    | { status: 'denied'; holder: string };

/** Creates an empty session. It is deleted if nobody joins within SESSION_TTL_MS. */
export function createSession(): string {
    const code = generateCode();
    const session: Session = { code, peers: new Map(), broadcastHolder: null, emptyTimer: null };
    sessions.set(code, session);
    armEmptyTimer(session);
    return code;
}

export function joinSession(ws: WebSocket, code: string): JoinResult {
    if (memberships.has(ws)) return { status: 'already_joined' };

    const session = sessions.get(code);
    if (!session) return { status: 'not_found' };
    if (session.peers.size >= MAX_PEERS) return { status: 'full' };

    const peers = [...session.peers.keys()];
    const peerId = generatePeerId(session);
    session.peers.set(peerId, ws);
    memberships.set(ws, { code, peerId });
    disarmEmptyTimer(session);

    return { status: 'ok', peerId, peers, broadcastHolder: session.broadcastHolder };
}

export function getMembership(ws: WebSocket): Membership | null {
    return memberships.get(ws) ?? null;
}

/** Looks up a member of ws's own session by peerId (null for ws itself or an unknown id). */
export function getPeer(ws: WebSocket, peerId: string): WebSocket | null {
    const session = sessionOf(ws);
    if (!session) return null;
    const peer = session.peers.get(peerId);
    return peer && peer !== ws ? peer : null;
}

/** Every other member of ws's session. */
export function getOtherPeers(ws: WebSocket): WebSocket[] {
    const session = sessionOf(ws);
    if (!session) return [];
    return [...session.peers.values()].filter((p) => p !== ws);
}

/** Every member of ws's session, ws included. */
export function getAllPeers(ws: WebSocket): WebSocket[] {
    const session = sessionOf(ws);
    return session ? [...session.peers.values()] : [];
}

/**
 * Removes ws from its session. Releases the broadcast lock if ws held it, and
 * starts the TTL timer if the session is now empty.
 */
export function removePeer(
    ws: WebSocket
): { peerId: string; remaining: WebSocket[]; lockReleased: boolean } | null {
    const membership = memberships.get(ws);
    if (!membership) return null;
    memberships.delete(ws);

    const session = sessions.get(membership.code);
    if (!session) return null;

    session.peers.delete(membership.peerId);
    const lockReleased = session.broadcastHolder === membership.peerId;
    if (lockReleased) session.broadcastHolder = null;
    if (session.peers.size === 0) armEmptyTimer(session);

    return { peerId: membership.peerId, remaining: [...session.peers.values()], lockReleased };
}

/** Null if ws isn't in a session. Claiming a lock you already hold is granted again, unchanged. */
export function claimBroadcast(ws: WebSocket): ClaimResult | null {
    const membership = memberships.get(ws);
    const session = sessionOf(ws);
    if (!membership || !session) return null;

    if (session.broadcastHolder === null) {
        session.broadcastHolder = membership.peerId;
        return { status: 'granted', changed: true };
    }
    if (session.broadcastHolder === membership.peerId) return { status: 'granted', changed: false };
    return { status: 'denied', holder: session.broadcastHolder };
}

/** Returns true if ws held the lock and released it. */
export function releaseBroadcast(ws: WebSocket): boolean {
    const membership = memberships.get(ws);
    const session = sessionOf(ws);
    if (!membership || !session || session.broadcastHolder !== membership.peerId) return false;
    session.broadcastHolder = null;
    return true;
}

export function hasSession(code: string): boolean {
    return sessions.has(code);
}

// helpers

function sessionOf(ws: WebSocket): Session | null {
    const membership = memberships.get(ws);
    return membership ? sessions.get(membership.code) ?? null : null;
}

function armEmptyTimer(session: Session) {
    disarmEmptyTimer(session);
    session.emptyTimer = setTimeout(() => {
        if (session.peers.size === 0) sessions.delete(session.code);
    }, SESSION_TTL_MS);
    session.emptyTimer.unref?.(); // don't keep the process alive for cleanup
}

function disarmEmptyTimer(session: Session) {
    if (session.emptyTimer) clearTimeout(session.emptyTimer);
    session.emptyTimer = null;
}

// 8 random URL-safe chars; carries nothing about the user.
function generatePeerId(session: Session): string {
    let id: string;
    do {
        id = randomBytes(6).toString('base64url');
    } while (session.peers.has(id));
    return id;
}

const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCode(): string {
    let code: string;
    do {
        code = Array.from({ length: 5 }, () =>
            CHARS[Math.floor(Math.random() * CHARS.length)]
        ).join('');
    } while (sessions.has(code)); // to guarantee uniqueness of the code
    return code;
}
