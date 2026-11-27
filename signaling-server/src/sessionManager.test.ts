import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { createSession, getOtherPeer, joinSession, removePeer } from './sessionManager';

// sessionManager only uses sockets as identity keys, so bare objects suffice.
const fakeSocket = () => ({}) as unknown as WebSocket;

describe('sessionManager', () => {
    it('creates a session with a 5-char code from the unambiguous alphabet', () => {
        const code = createSession(fakeSocket());
        expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
    });

    it('lets a second peer join and links the two peers', () => {
        const a = fakeSocket();
        const b = fakeSocket();
        const code = createSession(a);

        expect(joinSession(b, code)).toBe('ok');
        expect(getOtherPeer(a)).toBe(b);
        expect(getOtherPeer(b)).toBe(a);
    });

    it('rejects an unknown code', () => {
        expect(joinSession(fakeSocket(), 'ZZZZZ!')).toBe('not_found');
    });

    it('rejects a third peer when the session is full', () => {
        const code = createSession(fakeSocket());
        expect(joinSession(fakeSocket(), code)).toBe('ok');
        expect(joinSession(fakeSocket(), code)).toBe('full');
    });

    it('removes a peer, returning the other one and unlinking them', () => {
        const a = fakeSocket();
        const b = fakeSocket();
        const code = createSession(a);
        joinSession(b, code);

        expect(removePeer(a)).toBe(b);
        expect(getOtherPeer(b)).toBeNull();
        expect(getOtherPeer(a)).toBeNull();
        expect(removePeer(a)).toBeNull(); // already gone
    });

    it('keeps the session after its last peer leaves (create-then-rejoin flow)', () => {
        // The home page creates the session on a temporary socket and closes it;
        // both roles then JOIN_SESSION from the session page.
        const creator = fakeSocket();
        const code = createSession(creator);
        expect(removePeer(creator)).toBeNull();

        const initiator = fakeSocket();
        const answerer = fakeSocket();
        expect(joinSession(initiator, code)).toBe('ok');
        expect(joinSession(answerer, code)).toBe('ok');
        expect(getOtherPeer(initiator)).toBe(answerer);
        expect(joinSession(fakeSocket(), code)).toBe('full');
    });
});
