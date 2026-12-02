import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { GRACE_MS, MAX_PEERS, MAX_SESSIONS, RESUME_QUEUE_MAX, RESUME_QUEUE_MAX_BYTES, SESSION_TTL_MS } from './config';
import {
    claimBroadcast,
    createSession,
    detachPeer,
    getMembership,
    hasSession,
    joinSession,
    memberIds,
    releaseBroadcast,
    resumeSession,
    sendToOthers,
    sendToPeer,
} from './sessionManager';
import type { ServerMessage } from './protocol';

type Sock = WebSocket & { sent: ServerMessage[]; terminated: boolean };

function fakeSocket(): Sock {
    const ws = {
        readyState: 1,
        OPEN: 1,
        sent: [] as ServerMessage[],
        terminated: false,
        send(data: string) {
            this.sent.push(JSON.parse(data));
        },
        terminate() {
            this.terminated = true;
        },
    };
    return ws as unknown as Sock;
}

function join(ws: WebSocket, code: string) {
    const result = joinSession(ws, code);
    if (result.status !== 'ok') throw new Error(`join failed: ${result.status}`);
    return result;
}

/** Closes ws and lets its grace period run out. */
function leave(ws: WebSocket) {
    detachPeer(ws);
    vi.advanceTimersByTime(GRACE_MS);
}

describe('sessionManager', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('creates an empty session with a 6-char code from the unambiguous alphabet', () => {
        const code = createSession();
        expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
        expect(hasSession(code)).toBe(true);
    });

    it('defaults to 8 peers, a 60 s TTL, a 15 s grace period, 256 held messages (1 MB) and 10,000 sessions', () => {
        expect(MAX_PEERS).toBe(8);
        expect(SESSION_TTL_MS).toBe(60_000);
        expect(GRACE_MS).toBe(15_000);
        expect(RESUME_QUEUE_MAX).toBe(256);
        expect(RESUME_QUEUE_MAX_BYTES).toBe(1024 * 1024);
        expect(MAX_SESSIONS).toBe(10_000);
    });

    it('assigns each joiner a distinct peerId and resume token, and lists the members already there', () => {
        const code = createSession();
        const a = fakeSocket();
        const b = fakeSocket();

        const ja = join(a, code);
        expect(ja.peerId).toMatch(/^[A-Za-z0-9_-]{8}$/);
        expect(ja.resumeToken).toMatch(/^[A-Za-z0-9_-]{22}$/);
        expect(ja.peers).toEqual([]);
        expect(ja.broadcastHolder).toBeNull();

        const jb = join(b, code);
        expect(jb.peerId).not.toBe(ja.peerId);
        expect(jb.resumeToken).not.toBe(ja.resumeToken);
        expect(jb.peers).toEqual([ja.peerId]);

        expect(getMembership(a)).toEqual({ code, peerId: ja.peerId });
        expect(memberIds(code)).toEqual([ja.peerId, jb.peerId]);
        sendToOthers(a, { type: 'PING' });
        expect(b.sent).toEqual([{ type: 'PING' }]);
        expect(a.sent).toEqual([]);
    });

    it('does not send to unknown peer ids, your own id, or members of another session', () => {
        const a = fakeSocket();
        const ja = join(a, createSession());
        const other = fakeSocket();
        const jo = join(other, createSession());

        expect(sendToPeer(a, 'nobody00', { type: 'PING' })).toBe(false);
        expect(sendToPeer(a, ja.peerId, { type: 'PING' })).toBe(false);
        expect(sendToPeer(a, jo.peerId, { type: 'PING' })).toBe(false);
        expect(sendToPeer(fakeSocket(), ja.peerId, { type: 'PING' })).toBe(false); // not in a session
        expect(a.sent).toEqual([]);
        expect(other.sent).toEqual([]);
    });

    it('rejects an unknown code', () => {
        expect(joinSession(fakeSocket(), 'ZZZZZ!')).toEqual({ status: 'not_found' });
    });

    it('turns a joiner away once the session has MAX_PEERS members', () => {
        const code = createSession();
        for (let i = 0; i < MAX_PEERS; i++) join(fakeSocket(), code);
        expect(joinSession(fakeSocket(), code)).toEqual({ status: 'full' });
    });

    it('ignores a second JOIN from a socket that is already a member', () => {
        const a = fakeSocket();
        join(a, createSession());
        expect(joinSession(a, createSession())).toEqual({ status: 'already_joined' });
    });

    describe('grace period', () => {
        it('keeps a closed member for GRACE_MS, then removes it and tells the others', () => {
            vi.useFakeTimers();
            const code = createSession();
            const a = fakeSocket();
            const b = fakeSocket();
            const ja = join(a, code);
            const jb = join(b, code);

            detachPeer(a);
            expect(getMembership(a)).toBeNull();
            vi.advanceTimersByTime(GRACE_MS - 1);
            expect(memberIds(code)).toEqual([ja.peerId, jb.peerId]);
            expect(b.sent).toEqual([]);

            vi.advanceTimersByTime(1);
            expect(memberIds(code)).toEqual([jb.peerId]);
            expect(b.sent).toEqual([{ type: 'PEER_LEFT', peerId: ja.peerId }]);
            detachPeer(a); // already gone
            expect(memberIds(code)).toEqual([jb.peerId]);
        });

        it('counts members in their grace period toward MAX_PEERS', () => {
            const code = createSession();
            const sockets = Array.from({ length: MAX_PEERS }, () => fakeSocket());
            for (const ws of sockets) join(ws, code);
            detachPeer(sockets[0]);
            expect(joinSession(fakeSocket(), code)).toEqual({ status: 'full' });
        });

        it('holds messages for the member, and ends the grace early when too many pile up', () => {
            vi.useFakeTimers();
            const code = createSession();
            const a = fakeSocket();
            const b = fakeSocket();
            const ja = join(a, code);
            join(b, code);
            detachPeer(a);

            for (let i = 0; i < RESUME_QUEUE_MAX; i++) expect(sendToPeer(b, ja.peerId, { type: 'PING' })).toBe(true);
            expect(memberIds(code)).toContain(ja.peerId);
            sendToPeer(b, ja.peerId, { type: 'PING' });
            expect(memberIds(code)).not.toContain(ja.peerId);
            expect(b.sent).toEqual([{ type: 'PEER_LEFT', peerId: ja.peerId }]);
            expect(a.sent).toEqual([]);
        });

        it('ends the grace early when the held messages pass RESUME_QUEUE_MAX_BYTES', () => {
            const code = createSession();
            const a = fakeSocket();
            const b = fakeSocket();
            const ja = join(a, code);
            const jb = join(b, code);
            detachPeer(a);

            // A big OFFER, near the 64 KB maxPayload: the count limit alone would hold 256 of them.
            const offer: ServerMessage = { type: 'OFFER', from: jb.peerId, sdp: { type: 'offer', sdp: 'x'.repeat(60_000) } };
            const fits = Math.floor(RESUME_QUEUE_MAX_BYTES / JSON.stringify(offer).length);
            for (let i = 0; i < fits; i++) sendToPeer(b, ja.peerId, offer);
            expect(memberIds(code)).toContain(ja.peerId);
            sendToPeer(b, ja.peerId, offer);
            expect(memberIds(code)).not.toContain(ja.peerId);
            expect(b.sent).toEqual([{ type: 'PEER_LEFT', peerId: ja.peerId }]);
        });
    });

    describe('resume', () => {
        it('rebinds a new socket with the token and hands over the held messages', () => {
            vi.useFakeTimers();
            const code = createSession();
            const a = fakeSocket();
            const b = fakeSocket();
            const ja = join(a, code);
            join(b, code);
            detachPeer(a);
            sendToOthers(b, { type: 'BROADCAST_STATE', holder: null });

            const a2 = fakeSocket();
            const result = resumeSession(a2, { code, peerId: ja.peerId, resumeToken: ja.resumeToken, holding: false });
            expect(result).toEqual({ status: 'ok', connect: [], queued: [{ type: 'BROADCAST_STATE', holder: null }], lockTaken: false });
            expect(getMembership(a2)).toEqual({ code, peerId: ja.peerId });

            // The grace timer is gone and new messages go straight to the new socket.
            vi.advanceTimersByTime(GRACE_MS * 2);
            expect(memberIds(code)).toContain(ja.peerId);
            sendToOthers(b, { type: 'PING' });
            expect(a2.sent).toEqual([{ type: 'PING' }]);
            expect(b.sent).toEqual([]);
        });

        it('holds messages for a socket that is closing, and hands them over on resume', () => {
            const code = createSession();
            const a = fakeSocket();
            const b = fakeSocket();
            const ja = join(a, code);
            join(b, code);
            (a as unknown as { readyState: number }).readyState = 2; // CLOSING, no close event yet
            sendToOthers(b, { type: 'PING' });
            expect(a.sent).toEqual([]);
            detachPeer(a);

            const result = resumeSession(fakeSocket(), { code, peerId: ja.peerId, resumeToken: ja.resumeToken, holding: false });
            expect(result).toMatchObject({ status: 'ok', queued: [{ type: 'PING' }] });
        });

        it('rejects a wrong token, an unknown member, a malformed request, or a member socket', () => {
            const code = createSession();
            const a = fakeSocket();
            const ja = join(a, code);
            detachPeer(a);

            const bad = (req: object) => resumeSession(fakeSocket(), { code, peerId: ja.peerId, resumeToken: ja.resumeToken, holding: false, ...req });
            expect(bad({ resumeToken: 'A'.repeat(22) })).toEqual({ status: 'failed' });
            expect(bad({ peerId: 'nobody00' })).toEqual({ status: 'failed' }); // not restored: no new members
            expect(bad({ code: 'nope' })).toEqual({ status: 'failed' });
            expect(bad({ peerId: 42 })).toEqual({ status: 'failed' });
            expect(bad({ resumeToken: 'short' })).toEqual({ status: 'failed' });

            const member = fakeSocket();
            join(member, code);
            expect(resumeSession(member, { code, peerId: ja.peerId, resumeToken: ja.resumeToken, holding: false })).toEqual({ status: 'already_joined' });
        });

        it('takes over from an old socket the server still thinks is open', () => {
            const code = createSession();
            const a = fakeSocket();
            const b = fakeSocket();
            const ja = join(a, code);
            join(b, code);

            const a2 = fakeSocket();
            expect(resumeSession(a2, { code, peerId: ja.peerId, resumeToken: ja.resumeToken, holding: false }).status).toBe('ok');
            expect(a.terminated).toBe(true);
            expect(getMembership(a)).toBeNull();
            detachPeer(a); // its late close event changes nothing
            sendToOthers(b, { type: 'PING' });
            expect(a2.sent).toEqual([{ type: 'PING' }]);
        });

        it('keeps the lock for a holder that comes back', () => {
            vi.useFakeTimers();
            const code = createSession();
            const a = fakeSocket();
            const b = fakeSocket();
            const ja = join(a, code);
            join(b, code);
            claimBroadcast(a);
            detachPeer(a);
            vi.advanceTimersByTime(GRACE_MS - 1);

            const a2 = fakeSocket();
            resumeSession(a2, { code, peerId: ja.peerId, resumeToken: ja.resumeToken, holding: true });
            vi.advanceTimersByTime(GRACE_MS);
            expect(claimBroadcast(b)).toEqual({ status: 'denied', holder: ja.peerId });
            expect(releaseBroadcast(a2)).toBe(true);
        });
    });

    describe('restore after a restart', () => {
        const ids = ['peerAAAA', 'peerBBBB', 'peerCCCC'];
        const token = (i: number) => String(i).repeat(22);
        const restore = (ws: WebSocket, code: string, i: number, holding = false) =>
            resumeSession(ws, { code, peerId: ids[i], resumeToken: token(i), holding });

        it('recreates an unknown session and lets its other members back in for GRACE_MS', () => {
            vi.useFakeTimers();
            const code = 'RSTR22';
            const a = fakeSocket();
            expect(restore(a, code, 0)).toEqual({ status: 'ok', connect: [], queued: [], lockTaken: false });
            expect(hasSession(code)).toBe(true);

            const b = fakeSocket();
            expect(restore(b, code, 1).status).toBe('ok');
            expect(memberIds(code)).toEqual([ids[0], ids[1]]);
            expect(a.sent).toEqual([]); // they are already connected to each other

            // The claimed token is now the member's token.
            detachPeer(b);
            expect(resumeSession(fakeSocket(), { code, peerId: ids[1], resumeToken: token(0), holding: false })).toEqual({ status: 'failed' });

            vi.advanceTimersByTime(GRACE_MS);
            expect(restore(fakeSocket(), code, 2)).toEqual({ status: 'failed' });
        });

        it('gives the lock back to a returning broadcaster', () => {
            const code = 'RSTR33';
            const a = fakeSocket();
            restore(a, code, 0);
            const b = fakeSocket();
            expect(restore(b, code, 1, true).lockTaken).toBe(true);
            expect(claimBroadcast(a)).toEqual({ status: 'denied', holder: ids[1] });
            // A second "holder" doesn't take it.
            expect(restore(fakeSocket(), code, 2, true).lockTaken).toBe(false);
        });

        it('connects a returning member with those who joined fresh in the meantime', () => {
            const code = 'RSTR44';
            const a = fakeSocket();
            restore(a, code, 0);
            const fresh = fakeSocket();
            const jf = join(fresh, code);
            expect(jf.peers).toEqual([ids[0]]);

            const b = fakeSocket();
            expect(restore(b, code, 1)).toMatchObject({ status: 'ok', connect: [jf.peerId] });
            expect(fresh.sent).toEqual([{ type: 'PEER_JOINED', peerId: ids[1] }]);
            expect(a.sent).toEqual([]);
        });

        it('announces a free lock when the window closes without a returning broadcaster', () => {
            vi.useFakeTimers();
            const a = fakeSocket();
            restore(a, 'RSTR55', 0);
            vi.advanceTimersByTime(GRACE_MS);
            expect(a.sent).toEqual([{ type: 'BROADCAST_STATE', holder: null }]);

            const b = fakeSocket();
            restore(b, 'RSTR66', 0, true);
            vi.advanceTimersByTime(GRACE_MS);
            expect(b.sent).toEqual([]);
        });
    });

    describe('broadcast lock', () => {
        it('grants, denies with the holder, re-grants to the holder, and releases', () => {
            const code = createSession();
            const a = fakeSocket();
            const b = fakeSocket();
            const ja = join(a, code);
            join(b, code);

            expect(claimBroadcast(a)).toEqual({ status: 'granted', changed: true });
            expect(claimBroadcast(b)).toEqual({ status: 'denied', holder: ja.peerId });
            expect(claimBroadcast(a)).toEqual({ status: 'granted', changed: false });

            expect(releaseBroadcast(b)).toBe(false); // not the holder
            expect(releaseBroadcast(a)).toBe(true);
            expect(releaseBroadcast(a)).toBe(false); // already free
            expect(claimBroadcast(b)).toEqual({ status: 'granted', changed: true });
        });

        it('reports the holder to a late joiner', () => {
            const code = createSession();
            const a = fakeSocket();
            const ja = join(a, code);
            claimBroadcast(a);
            expect(join(fakeSocket(), code).broadcastHolder).toBe(ja.peerId);
        });

        it("is kept through the holder's grace period and released when it ends", () => {
            vi.useFakeTimers();
            const code = createSession();
            const a = fakeSocket();
            const b = fakeSocket();
            const ja = join(a, code);
            join(b, code);
            claimBroadcast(a);

            detachPeer(a);
            expect(claimBroadcast(b)).toEqual({ status: 'denied', holder: ja.peerId });
            vi.advanceTimersByTime(GRACE_MS);
            expect(b.sent).toEqual([
                { type: 'PEER_LEFT', peerId: ja.peerId },
                { type: 'BROADCAST_STATE', holder: null },
            ]);
            expect(claimBroadcast(b)).toEqual({ status: 'granted', changed: true });
        });

        it('ignores sockets that are not in a session', () => {
            expect(claimBroadcast(fakeSocket())).toBeNull();
            expect(releaseBroadcast(fakeSocket())).toBe(false);
        });
    });

    describe('empty-session TTL', () => {
        it('deletes a session nobody joins within the TTL', () => {
            vi.useFakeTimers();
            const code = createSession();
            vi.advanceTimersByTime(SESSION_TTL_MS - 1);
            expect(hasSession(code)).toBe(true);
            vi.advanceTimersByTime(1);
            expect(hasSession(code)).toBe(false);
            expect(joinSession(fakeSocket(), code)).toEqual({ status: 'not_found' });
        });

        it('keeps the session while it has members', () => {
            vi.useFakeTimers();
            const code = createSession();
            join(fakeSocket(), code);
            vi.advanceTimersByTime(SESSION_TTL_MS * 10);
            expect(hasSession(code)).toBe(true);
        });

        it('re-arms when the last member leaves, and a rejoin inside the window keeps it', () => {
            // Create-then-rejoin flow, then both peers reload the page.
            vi.useFakeTimers();
            const code = createSession();
            vi.advanceTimersByTime(SESSION_TTL_MS / 2);
            const a = fakeSocket();
            join(a, code);
            leave(a);

            vi.advanceTimersByTime(SESSION_TTL_MS - 1);
            expect(hasSession(code)).toBe(true);
            const b = fakeSocket();
            join(b, code); // cancels the deletion
            vi.advanceTimersByTime(SESSION_TTL_MS);
            expect(hasSession(code)).toBe(true);

            // The last member's grace period comes first, then the TTL.
            detachPeer(b);
            vi.advanceTimersByTime(GRACE_MS + SESSION_TTL_MS - 1);
            expect(hasSession(code)).toBe(true);
            vi.advanceTimersByTime(1);
            expect(hasSession(code)).toBe(false);
        });
    });
});
