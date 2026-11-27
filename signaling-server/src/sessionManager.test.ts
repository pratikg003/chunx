import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { MAX_PEERS, SESSION_TTL_MS } from './config';
import {
    claimBroadcast,
    createSession,
    getMembership,
    getOtherPeers,
    getPeer,
    hasSession,
    joinSession,
    releaseBroadcast,
    removePeer,
} from './sessionManager';

// sessionManager only uses sockets as identity keys, so bare objects suffice.
const fakeSocket = () => ({}) as unknown as WebSocket;

function join(ws: WebSocket, code: string) {
    const result = joinSession(ws, code);
    if (result.status !== 'ok') throw new Error(`join failed: ${result.status}`);
    return result;
}

describe('sessionManager', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('creates an empty session with a 5-char code from the unambiguous alphabet', () => {
        const code = createSession();
        expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
        expect(hasSession(code)).toBe(true);
    });

    it('defaults to 8 peers and a 60 s TTL', () => {
        expect(MAX_PEERS).toBe(8);
        expect(SESSION_TTL_MS).toBe(60_000);
    });

    it('assigns each joiner a distinct peerId and lists the members already there', () => {
        const code = createSession();
        const a = fakeSocket();
        const b = fakeSocket();

        const ja = join(a, code);
        expect(ja.peerId).toMatch(/^[A-Za-z0-9_-]{8}$/);
        expect(ja.peers).toEqual([]);
        expect(ja.broadcastHolder).toBeNull();

        const jb = join(b, code);
        expect(jb.peerId).not.toBe(ja.peerId);
        expect(jb.peers).toEqual([ja.peerId]);

        expect(getMembership(a)).toEqual({ code, peerId: ja.peerId });
        expect(getPeer(a, jb.peerId)).toBe(b);
        expect(getPeer(b, ja.peerId)).toBe(a);
        expect(getOtherPeers(a)).toEqual([b]);
    });

    it('does not resolve unknown peer ids, your own id, or members of another session', () => {
        const a = fakeSocket();
        const ja = join(a, createSession());
        const other = fakeSocket();
        const jo = join(other, createSession());

        expect(getPeer(a, 'nobody00')).toBeNull();
        expect(getPeer(a, ja.peerId)).toBeNull();
        expect(getPeer(a, jo.peerId)).toBeNull();
        expect(getPeer(fakeSocket(), ja.peerId)).toBeNull(); // not in a session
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

    it('removes a peer and returns its id and the remaining members', () => {
        const code = createSession();
        const a = fakeSocket();
        const b = fakeSocket();
        const c = fakeSocket();
        const ja = join(a, code);
        const jb = join(b, code);
        join(c, code);

        expect(removePeer(a)).toEqual({ peerId: ja.peerId, remaining: [b, c], lockReleased: false });
        expect(getPeer(b, ja.peerId)).toBeNull();
        expect(getMembership(a)).toBeNull();
        expect(removePeer(a)).toBeNull(); // already gone
        expect(getPeer(c, jb.peerId)).toBe(b);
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

        it('is released when the holder leaves', () => {
            const code = createSession();
            const a = fakeSocket();
            const b = fakeSocket();
            join(a, code);
            join(b, code);
            claimBroadcast(a);

            expect(removePeer(a)?.lockReleased).toBe(true);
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
            removePeer(a);

            vi.advanceTimersByTime(SESSION_TTL_MS - 1);
            expect(hasSession(code)).toBe(true);
            const b = fakeSocket();
            join(b, code); // cancels the deletion
            vi.advanceTimersByTime(SESSION_TTL_MS);
            expect(hasSession(code)).toBe(true);

            removePeer(b);
            vi.advanceTimersByTime(SESSION_TTL_MS);
            expect(hasSession(code)).toBe(false);
        });
    });
});
