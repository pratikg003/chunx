import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { handleClose, handleMessage } from './relay';
import type { ServerMessage } from './protocol';

interface FakeSocket {
    readyState: number;
    OPEN: number;
    sent: ServerMessage[];
    send(data: string): void;
}

function fakeSocket(): FakeSocket & WebSocket {
    const ws: FakeSocket = {
        readyState: 1,
        OPEN: 1,
        sent: [],
        send(data: string) {
            this.sent.push(JSON.parse(data));
        },
    };
    return ws as FakeSocket & WebSocket;
}

const msg = (m: object) => JSON.stringify(m);

function createAndJoin() {
    const a = fakeSocket();
    const b = fakeSocket();
    handleMessage(a, msg({ type: 'CREATE_SESSION' }));
    const created = a.sent[0];
    if (created.type !== 'SESSION_CREATED') throw new Error('expected SESSION_CREATED');
    handleMessage(b, msg({ type: 'JOIN_SESSION', code: created.code }));
    return { a, b, code: created.code };
}

describe('relay', () => {
    it('answers CREATE_SESSION with SESSION_CREATED', () => {
        const ws = fakeSocket();
        handleMessage(ws, msg({ type: 'CREATE_SESSION' }));
        expect(ws.sent).toEqual([{ type: 'SESSION_CREATED', code: expect.any(String) }]);
    });

    it('confirms JOIN_SESSION to the joiner and notifies the other peer', () => {
        const { a, b, code } = createAndJoin();
        expect(b.sent).toEqual([{ type: 'SESSION_JOINED', code }]);
        expect(a.sent.at(-1)).toEqual({ type: 'PEER_JOINED' });
    });

    it('reports unknown and full sessions', () => {
        const { code } = createAndJoin();
        const late = fakeSocket();
        handleMessage(late, msg({ type: 'JOIN_SESSION', code }));
        expect(late.sent).toEqual([{ type: 'SESSION_FULL' }]);

        const lost = fakeSocket();
        handleMessage(lost, msg({ type: 'JOIN_SESSION', code: 'NOPE!' }));
        expect(lost.sent).toEqual([{ type: 'SESSION_NOT_FOUND' }]);
    });

    it('forwards OFFER verbatim to the other peer only', () => {
        const { a, b } = createAndJoin();
        const offer = { type: 'OFFER', sdp: { type: 'offer', sdp: 'v=0' } };
        const aBefore = a.sent.length;
        const bBefore = b.sent.length;

        handleMessage(a, msg(offer));

        expect(b.sent.slice(bBefore)).toEqual([offer]);
        expect(a.sent.length).toBe(aBefore);
    });

    it('ignores invalid JSON', () => {
        const ws = fakeSocket();
        expect(() => handleMessage(ws, '{not json')).not.toThrow();
        expect(ws.sent).toEqual([]);
    });

    it('sends PEER_DISCONNECTED to the remaining peer on close', () => {
        const { a, b } = createAndJoin();
        handleClose(a);
        expect(b.sent.at(-1)).toEqual({ type: 'PEER_DISCONNECTED' });
    });
});
