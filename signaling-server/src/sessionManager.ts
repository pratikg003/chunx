import { randomBytes, timingSafeEqual } from "crypto";
import { WebSocket } from "ws";
import { GRACE_MS, MAX_PEERS, RESUME_QUEUE_MAX, SESSION_TTL_MS } from "./config";
import type { ServerMessage } from "./protocol";
import { send } from "./send";

/**
 * In-memory sessions and their members.
 *
 * A member whose socket closes isn't removed at once: for GRACE_MS it keeps
 * its peerId, its place and the broadcast lock, and messages to it are held.
 * RESUME_SESSION with its resumeToken binds a new socket and delivers them.
 * If nobody resumes it in time, the others get PEER_LEFT.
 *
 * After a server restart every session is gone. RESUME_SESSION then
 * recreates the session under its old code, and for GRACE_MS the session's
 * other members can come back with their old peerIds too ("restored").
 */

interface Member {
    peerId: string;
    token: string;
    ws: WebSocket | null; // null during the grace period
    queue: ServerMessage[]; // held while ws is null
    graceTimer: ReturnType<typeof setTimeout> | null;
    /** Joined with JOIN_SESSION while the session was being restored. */
    fresh: boolean;
}

interface Session {
    code: string;
    members: Map<string, Member>; // at most MAX_PEERS
    broadcastHolder: string | null; // peerId holding the broadcast lock
    emptyTimer: ReturnType<typeof setTimeout> | null; // deletes the session while it has no members
    restoreTimer: ReturnType<typeof setTimeout> | null; // set while restored members may come back
}

interface Membership {
    code: string;
    peerId: string;
}

const sessions = new Map<string, Session>();
const memberships = new Map<WebSocket, Membership>(); // finds a socket's session and peerId

export type JoinResult =
    | { status: 'ok'; peerId: string; resumeToken: string; peers: string[]; broadcastHolder: string | null }
    | { status: 'not_found' | 'full' | 'already_joined' };

export interface ResumeRequest {
    code: unknown;
    peerId: unknown;
    resumeToken: unknown;
    holding: unknown;
}

export type ResumeResult =
    | {
        status: 'ok';
        /** Members the resumer must offer to. */
        connect: string[];
        /** Messages held during the grace period, to deliver after RESUMED. */
        queued: ServerMessage[];
        /** The resumer took the (free) lock of a restored session. */
        lockTaken: boolean;
    }
    | { status: 'failed' | 'already_joined' };

export type ClaimResult =
    | { status: 'granted'; changed: boolean }
    | { status: 'denied'; holder: string };

const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/;
const PEER_ID_RE = /^[A-Za-z0-9_-]{8}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;

/** Creates an empty session. It is deleted if nobody joins within SESSION_TTL_MS. */
export function createSession(): string {
    const code = generateCode();
    const session = newSession(code);
    armEmptyTimer(session);
    return code;
}

export function joinSession(ws: WebSocket, code: string): JoinResult {
    if (memberships.has(ws)) return { status: 'already_joined' };

    const session = sessions.get(code);
    if (!session) return { status: 'not_found' };
    if (session.members.size >= MAX_PEERS) return { status: 'full' };

    const peers = [...session.members.keys()];
    const peerId = generatePeerId(session);
    const member = addMember(session, ws, peerId, randomBytes(16).toString('base64url'));
    member.fresh = session.restoreTimer !== null;

    return { status: 'ok', peerId, resumeToken: member.token, peers, broadcastHolder: session.broadcastHolder };
}

/** Rebinds ws to a member in (or not yet noticed to be in) its grace period, or restores one. */
export function resumeSession(ws: WebSocket, req: ResumeRequest): ResumeResult {
    if (memberships.has(ws)) return { status: 'already_joined' };
    const { code, peerId, resumeToken } = req;
    if (typeof code !== 'string' || !CODE_RE.test(code)) return { status: 'failed' };
    if (typeof peerId !== 'string' || !PEER_ID_RE.test(peerId)) return { status: 'failed' };
    if (typeof resumeToken !== 'string' || !TOKEN_RE.test(resumeToken)) return { status: 'failed' };

    let session = sessions.get(code);
    const member = session?.members.get(peerId);
    if (session && member) {
        if (!sameToken(member.token, resumeToken)) return { status: 'failed' };
        // The old socket may still look open (the server hasn't noticed it
        // died). Unbind it first, so its close event does nothing.
        const old = member.ws;
        if (old) {
            memberships.delete(old);
            old.terminate();
        }
        if (member.graceTimer) clearTimeout(member.graceTimer);
        member.graceTimer = null;
        member.ws = ws;
        memberships.set(ws, { code, peerId });
        const queued = member.queue;
        member.queue = [];
        return { status: 'ok', connect: [], queued, lockTaken: false };
    }

    // Restoring after a restart: a session we don't know, or one recreated
    // by another member moments ago.
    if (!session) {
        session = newSession(code);
        session.restoreTimer = setTimeout(() => endRestore(session!), GRACE_MS);
        session.restoreTimer.unref?.();
    } else if (session.restoreTimer === null || session.members.size >= MAX_PEERS) {
        return { status: 'failed' };
    }
    const fresh = [...session.members.values()].filter((m) => m.fresh);
    addMember(session, ws, peerId, resumeToken);
    for (const m of fresh) deliver(session, m, { type: 'PEER_JOINED', peerId });
    const lockTaken = req.holding === true && session.broadcastHolder === null;
    if (lockTaken) session.broadcastHolder = peerId;
    return { status: 'ok', connect: fresh.map((m) => m.peerId), queued: [], lockTaken };
}

export function getMembership(ws: WebSocket): Membership | null {
    return memberships.get(ws) ?? null;
}

/** Sends to member `peerId` of ws's own session (not ws itself). False if there's no such member. */
export function sendToPeer(ws: WebSocket, peerId: string, message: ServerMessage): boolean {
    const session = sessionOf(ws);
    const self = memberships.get(ws);
    const member = session?.members.get(peerId);
    if (!session || !member || member.peerId === self?.peerId) return false;
    deliver(session, member, message);
    return true;
}

/** Sends to every other member of ws's session. */
export function sendToOthers(ws: WebSocket, message: ServerMessage) {
    const session = sessionOf(ws);
    const self = memberships.get(ws);
    if (!session) return;
    for (const m of [...session.members.values()]) if (m.peerId !== self?.peerId) deliver(session, m, message);
}

/** Sends to every member of ws's session, ws included. */
export function sendToAll(ws: WebSocket, message: ServerMessage) {
    const session = sessionOf(ws);
    if (!session) return;
    for (const m of [...session.members.values()]) deliver(session, m, message);
}

/**
 * ws closed. Its member enters the grace period, or with `leaving` (the
 * client closed it on purpose, or its page went away) leaves at once.
 */
export function detachPeer(ws: WebSocket, leaving = false) {
    const membership = memberships.get(ws);
    if (!membership) return;
    memberships.delete(ws);
    const session = sessions.get(membership.code);
    const member = session?.members.get(membership.peerId);
    if (!session || !member || member.ws !== ws) return;
    member.ws = null;
    if (leaving) {
        expire(session, member);
        return;
    }
    member.graceTimer = setTimeout(() => expire(session, member), GRACE_MS);
    member.graceTimer.unref?.();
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

/** Members of a session, for tests and diagnostics. */
export function memberIds(code: string): string[] {
    return [...(sessions.get(code)?.members.keys() ?? [])];
}

/** Forgets every session, as a restart would. Sockets are left to the caller. */
export function resetAll() {
    for (const session of sessions.values()) {
        disarmEmptyTimer(session);
        if (session.restoreTimer) clearTimeout(session.restoreTimer);
        for (const m of session.members.values()) if (m.graceTimer) clearTimeout(m.graceTimer);
    }
    sessions.clear();
    memberships.clear();
}

// helpers

function newSession(code: string): Session {
    const session: Session = { code, members: new Map(), broadcastHolder: null, emptyTimer: null, restoreTimer: null };
    sessions.set(code, session);
    return session;
}

function addMember(session: Session, ws: WebSocket, peerId: string, token: string): Member {
    const member: Member = { peerId, token, ws, queue: [], graceTimer: null, fresh: false };
    session.members.set(peerId, member);
    memberships.set(ws, { code: session.code, peerId });
    disarmEmptyTimer(session);
    return member;
}

/**
 * Sends now, or holds the message while the member is in its grace period.
 * A socket that is already closing (its close event hasn't fired yet) gets
 * the message held too, rather than lost.
 */
function deliver(session: Session, member: Member, message: ServerMessage) {
    if (session.members.get(member.peerId) !== member) return;
    if (member.ws && member.ws.readyState === member.ws.OPEN) {
        send(member.ws, message);
        return;
    }
    if (member.queue.length >= RESUME_QUEUE_MAX) {
        expire(session, member);
        return;
    }
    member.queue.push(message);
}

/** A member's grace period ended: it has left. */
function expire(session: Session, member: Member) {
    if (session.members.get(member.peerId) !== member) return;
    if (member.graceTimer) clearTimeout(member.graceTimer);
    session.members.delete(member.peerId);
    if (member.ws) memberships.delete(member.ws);
    const lockReleased = session.broadcastHolder === member.peerId;
    if (lockReleased) session.broadcastHolder = null;
    if (session.members.size === 0) armEmptyTimer(session);

    for (const m of [...session.members.values()]) deliver(session, m, { type: 'PEER_LEFT', peerId: member.peerId });
    if (lockReleased) {
        for (const m of [...session.members.values()]) deliver(session, m, { type: 'BROADCAST_STATE', holder: null });
    }
}

/**
 * The restore window closed. If no returning member claimed the lock, tell
 * everyone it is free: a broadcast that ended, or whose sender never came
 * back, ended while the server was gone.
 */
function endRestore(session: Session) {
    session.restoreTimer = null;
    for (const m of session.members.values()) m.fresh = false;
    if (sessions.get(session.code) !== session || session.broadcastHolder !== null) return;
    for (const m of [...session.members.values()]) deliver(session, m, { type: 'BROADCAST_STATE', holder: null });
}

function sessionOf(ws: WebSocket): Session | null {
    const membership = memberships.get(ws);
    return membership ? sessions.get(membership.code) ?? null : null;
}

function sameToken(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}

function armEmptyTimer(session: Session) {
    disarmEmptyTimer(session);
    session.emptyTimer = setTimeout(() => {
        if (session.members.size === 0 && sessions.get(session.code) === session) sessions.delete(session.code);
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
    } while (session.members.has(id));
    return id;
}

function generateCode(): string {
    let code: string;
    do {
        code = Array.from({ length: 5 }, () =>
            CHARS[Math.floor(Math.random() * CHARS.length)]
        ).join('');
    } while (sessions.has(code)); // to guarantee uniqueness of the code
    return code;
}
