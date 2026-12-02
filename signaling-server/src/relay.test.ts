import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { handleClose, handleMessage, resetLimits } from './relay';
import { CREATE_LIMIT, FAILED_JOIN_LIMIT, GRACE_MS, JOIN_LIMIT, MESSAGE_BURST, MESSAGE_RATE } from './config';
import type { ServerMessage } from './protocol';

interface FakeSocket {
    readyState: number;
    OPEN: number;
    sent: ServerMessage[];
    closedWith: number | null;
    send(data: string): void;
    close(code: number): void;
    terminate(): void;
}

type Sock = FakeSocket & WebSocket;

function fakeSocket(): Sock {
    const ws: FakeSocket = {
        readyState: 1,
        OPEN: 1,
        sent: [],
        closedWith: null,
        send(data: string) {
            this.sent.push(JSON.parse(data));
        },
        close(code: number) {
            this.closedWith = code;
            this.readyState = 2; // CLOSING
        },
        terminate() {},
    };
    return ws as Sock;
}

const msg = (m: object) => JSON.stringify(m);

function createSession(): string {
    const creator = fakeSocket();
    handleMessage(creator, msg({ type: 'CREATE_SESSION' }));
    const created = creator.sent[0];
    if (created.type !== 'SESSION_CREATED') throw new Error('expected SESSION_CREATED');
    return created.code;
}

/** Joins and returns the socket with its assigned peerId and resume token. */
function join(code: string): { ws: Sock; id: string; token: string } {
    const ws = fakeSocket();
    handleMessage(ws, msg({ type: 'JOIN_SESSION', code }));
    const joined = ws.sent[0];
    if (joined?.type !== 'JOINED') throw new Error('expected JOINED');
    return { ws, id: joined.peerId, token: joined.resumeToken };
}

function group(n: number) {
    const code = createSession();
    return { code, peers: Array.from({ length: n }, () => join(code)) };
}

const since = (ws: Sock, fn: () => void) => {
    const before = ws.sent.length;
    fn();
    return ws.sent.slice(before);
};

describe('relay', () => {
    afterEach(() => {
        resetLimits();
    });

    it('answers CREATE_SESSION with SESSION_CREATED without joining the creator', () => {
        const ws = fakeSocket();
        handleMessage(ws, msg({ type: 'CREATE_SESSION' }));
        expect(ws.sent).toEqual([{ type: 'SESSION_CREATED', code: expect.any(String) }]);

        // The creator isn't a member: the first joiner sees an empty session.
        const code = (ws.sent[0] as { code: string }).code;
        const first = fakeSocket();
        handleMessage(first, msg({ type: 'JOIN_SESSION', code }));
        expect(first.sent).toEqual([
            { type: 'JOINED', peerId: expect.any(String), resumeToken: expect.any(String), peers: [], broadcastHolder: null },
        ]);
        expect(ws.sent).toHaveLength(1);
    });

    it('sends JOINED with the existing members and PEER_JOINED to each of them', () => {
        const { code, peers: [a, b] } = group(2);
        const c = fakeSocket();
        handleMessage(c, msg({ type: 'JOIN_SESSION', code }));

        const joined = c.sent[0];
        expect(joined).toEqual({
            type: 'JOINED',
            peerId: expect.any(String),
            resumeToken: expect.any(String),
            peers: [a.id, b.id],
            broadcastHolder: null,
        });
        const cId = (joined as { peerId: string }).peerId;
        expect(a.ws.sent.at(-1)).toEqual({ type: 'PEER_JOINED', peerId: cId });
        expect(b.ws.sent.at(-1)).toEqual({ type: 'PEER_JOINED', peerId: cId });
    });

    it('reports unknown and full sessions', () => {
        const { code } = group(8);
        const late = fakeSocket();
        handleMessage(late, msg({ type: 'JOIN_SESSION', code }));
        expect(late.sent).toEqual([{ type: 'SESSION_FULL', max: 8 }]);

        const lost = fakeSocket();
        handleMessage(lost, msg({ type: 'JOIN_SESSION', code: 'NOPE!' }));
        expect(lost.sent).toEqual([{ type: 'SESSION_NOT_FOUND' }]);
    });

    it('ignores a second JOIN_SESSION from a member', () => {
        const { code, peers: [a, b] } = group(2);
        const bBefore = b.ws.sent.length;
        expect(since(a.ws, () => handleMessage(a.ws, msg({ type: 'JOIN_SESSION', code })))).toEqual([]);
        expect(b.ws.sent.length).toBe(bBefore);
    });

    describe('targeted relay', () => {
        it('routes OFFER, ANSWER and ICE_CANDIDATE to `to` only, replacing `to` with `from`', () => {
            const { peers: [a, b, c] } = group(3);
            const sdp = { type: 'offer', sdp: 'v=0' };
            const candidate = { candidate: 'candidate:1', sdpMid: '0' };

            const toB = since(b.ws, () => {
                handleMessage(a.ws, msg({ type: 'OFFER', to: b.id, sdp, extra: 'dropped' }));
                handleMessage(a.ws, msg({ type: 'ICE_CANDIDATE', to: b.id, candidate }));
            });
            expect(toB).toEqual([
                { type: 'OFFER', from: a.id, sdp },
                { type: 'ICE_CANDIDATE', from: a.id, candidate },
            ]);

            const answer = { type: 'answer', sdp: 'v=0' };
            expect(since(a.ws, () => handleMessage(b.ws, msg({ type: 'ANSWER', to: a.id, sdp: answer }))))
                .toEqual([{ type: 'ANSWER', from: b.id, sdp: answer }]);
            expect(c.ws.sent.filter((m) => m.type === 'OFFER' || m.type === 'ANSWER' || m.type === 'ICE_CANDIDATE'))
                .toEqual([]);
        });

        it('drops messages to an unknown peer, to yourself, or from a non-member', () => {
            const { peers: [a, b] } = group(2);
            const other = group(1).peers[0];
            const all = [a.ws, b.ws, other.ws];
            const counts = () => all.map((ws) => ws.sent.length);
            const before = counts();

            const offer = { type: 'offer', sdp: 'v=0' };
            handleMessage(a.ws, msg({ type: 'OFFER', to: 'unknown0', sdp: offer }));
            handleMessage(a.ws, msg({ type: 'OFFER', to: a.id, sdp: offer }));
            handleMessage(a.ws, msg({ type: 'OFFER', to: other.id, sdp: offer })); // another session
            handleMessage(a.ws, msg({ type: 'OFFER', sdp: offer })); // no `to`
            handleMessage(fakeSocket(), msg({ type: 'OFFER', to: b.id, sdp: offer }));

            expect(counts()).toEqual(before);
        });
    });

    describe('broadcast lock', () => {
        it('grants the first claim and tells every member', () => {
            const { peers: [a, b] } = group(2);
            handleMessage(a.ws, msg({ type: 'BROADCAST_CLAIM' }));
            expect(a.ws.sent.slice(-2)).toEqual([
                { type: 'BROADCAST_GRANTED' },
                { type: 'BROADCAST_STATE', holder: a.id },
            ]);
            expect(b.ws.sent.at(-1)).toEqual({ type: 'BROADCAST_STATE', holder: a.id });
        });

        it('denies a second claimer with the holder and re-grants the holder silently', () => {
            const { peers: [a, b] } = group(2);
            handleMessage(a.ws, msg({ type: 'BROADCAST_CLAIM' }));

            expect(since(b.ws, () => handleMessage(b.ws, msg({ type: 'BROADCAST_CLAIM' }))))
                .toEqual([{ type: 'BROADCAST_DENIED', holder: a.id }]);

            const bBefore = b.ws.sent.length;
            expect(since(a.ws, () => handleMessage(a.ws, msg({ type: 'BROADCAST_CLAIM' }))))
                .toEqual([{ type: 'BROADCAST_GRANTED' }]);
            expect(b.ws.sent.length).toBe(bBefore);
        });

        it('releases on BROADCAST_RELEASE from the holder only', () => {
            const { peers: [a, b] } = group(2);
            handleMessage(a.ws, msg({ type: 'BROADCAST_CLAIM' }));

            expect(since(a.ws, () => handleMessage(b.ws, msg({ type: 'BROADCAST_RELEASE' })))).toEqual([]);

            const toB = since(b.ws, () => handleMessage(a.ws, msg({ type: 'BROADCAST_RELEASE' })));
            expect(toB).toEqual([{ type: 'BROADCAST_STATE', holder: null }]);
            expect(a.ws.sent.at(-1)).toEqual({ type: 'BROADCAST_STATE', holder: null });

            handleMessage(b.ws, msg({ type: 'BROADCAST_CLAIM' }));
            expect(b.ws.sent.slice(-2)).toEqual([
                { type: 'BROADCAST_GRANTED' },
                { type: 'BROADCAST_STATE', holder: b.id },
            ]);
        });

        it('tells a late joiner who holds the lock', () => {
            const { code, peers: [a] } = group(1);
            handleMessage(a.ws, msg({ type: 'BROADCAST_CLAIM' }));
            const late = fakeSocket();
            handleMessage(late, msg({ type: 'JOIN_SESSION', code }));
            expect(late.sent[0]).toMatchObject({ type: 'JOINED', broadcastHolder: a.id });
        });

        it('ignores lock messages from a non-member', () => {
            const ws = fakeSocket();
            handleMessage(ws, msg({ type: 'BROADCAST_CLAIM' }));
            handleMessage(ws, msg({ type: 'BROADCAST_RELEASE' }));
            expect(ws.sent).toEqual([]);
        });
    });

    describe('socket close', () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        it('sends PEER_LEFT to every remaining member once the grace period ends', () => {
            vi.useFakeTimers();
            const { peers: [a, b, c] } = group(3);
            expect(since(b.ws, () => handleClose(a.ws, 1006))).toEqual([]); // dropped, not closed
            const toB = since(b.ws, () => vi.advanceTimersByTime(GRACE_MS));
            expect(toB).toEqual([{ type: 'PEER_LEFT', peerId: a.id }]);
            expect(c.ws.sent.at(-1)).toEqual({ type: 'PEER_LEFT', peerId: a.id });
            expect(since(b.ws, () => handleClose(a.ws))).toEqual([]); // second close is a no-op
        });

        it('lets a member go at once when it closed the socket on purpose (1000) or its page went away (1001)', () => {
            const { peers: [a, b, c] } = group(3);
            handleMessage(a.ws, msg({ type: 'BROADCAST_CLAIM' }));
            expect(since(c.ws, () => handleClose(a.ws, 1001))).toEqual([
                { type: 'PEER_LEFT', peerId: a.id },
                { type: 'BROADCAST_STATE', holder: null },
            ]);
            expect(since(c.ws, () => handleClose(b.ws, 1000))).toEqual([{ type: 'PEER_LEFT', peerId: b.id }]);
        });

        it('releases the lock when its holder does not come back', () => {
            vi.useFakeTimers();
            const { peers: [a, b, c] } = group(3);
            handleMessage(a.ws, msg({ type: 'BROADCAST_CLAIM' }));
            handleClose(a.ws);
            const toB = since(b.ws, () => vi.advanceTimersByTime(GRACE_MS));
            expect(toB).toEqual([
                { type: 'PEER_LEFT', peerId: a.id },
                { type: 'BROADCAST_STATE', holder: null },
            ]);
            expect(c.ws.sent.at(-1)).toEqual({ type: 'BROADCAST_STATE', holder: null });

            handleMessage(b.ws, msg({ type: 'BROADCAST_CLAIM' }));
            expect(b.ws.sent.at(-2)).toEqual({ type: 'BROADCAST_GRANTED' });
        });

        it('resumes a member inside the grace period: RESUMED, then what it missed, and no PEER_LEFT', () => {
            vi.useFakeTimers();
            const { code, peers: [a, b] } = group(2);
            handleMessage(a.ws, msg({ type: 'BROADCAST_CLAIM' }));
            handleClose(a.ws);

            // Meanwhile someone joins and offers to a.
            const c = join(code);
            const sdp = { type: 'offer', sdp: 'v=0' };
            handleMessage(c.ws, msg({ type: 'OFFER', to: a.id, sdp }));
            vi.advanceTimersByTime(GRACE_MS - 1);

            const a2 = fakeSocket();
            handleMessage(a2, msg({ type: 'RESUME_SESSION', code, peerId: a.id, resumeToken: a.token, holding: true }));
            expect(a2.sent).toEqual([
                { type: 'RESUMED', connect: [] },
                { type: 'PEER_JOINED', peerId: c.id },
                { type: 'OFFER', from: c.id, sdp },
            ]);
            vi.advanceTimersByTime(GRACE_MS);
            expect(b.ws.sent.filter((m) => m.type === 'PEER_LEFT' || m.type === 'BROADCAST_STATE')).toEqual([
                { type: 'BROADCAST_STATE', holder: a.id },
            ]);

            // The resumed socket is a full member again: routing and the lock.
            handleMessage(a2, msg({ type: 'ANSWER', to: c.id, sdp }));
            expect(c.ws.sent.at(-1)).toEqual({ type: 'ANSWER', from: a.id, sdp });
            expect(since(b.ws, () => handleMessage(a2, msg({ type: 'BROADCAST_RELEASE' })))).toEqual([
                { type: 'BROADCAST_STATE', holder: null },
            ]);
        });

        it('answers a resume it cannot honour with RESUME_FAILED', () => {
            const { code, peers: [a] } = group(1);
            const ws = fakeSocket();
            handleMessage(ws, msg({ type: 'RESUME_SESSION', code, peerId: a.id, resumeToken: 'x'.repeat(22), holding: false }));
            expect(ws.sent).toEqual([{ type: 'RESUME_FAILED' }]);
        });

        it('restores a session the server forgot, and the returning broadcaster takes the lock', () => {
            const code = 'QRSTUV';
            const a = fakeSocket();
            handleMessage(a, msg({ type: 'RESUME_SESSION', code, peerId: 'aaaaaaaa', resumeToken: 'a'.repeat(22), holding: false }));
            expect(a.sent).toEqual([{ type: 'RESUMED', connect: [] }]);

            const b = fakeSocket();
            handleMessage(b, msg({ type: 'RESUME_SESSION', code, peerId: 'bbbbbbbb', resumeToken: 'b'.repeat(22), holding: true }));
            expect(b.sent).toEqual([
                { type: 'RESUMED', connect: [] },
                { type: 'BROADCAST_STATE', holder: 'bbbbbbbb' },
            ]);
            expect(a.sent.at(-1)).toEqual({ type: 'BROADCAST_STATE', holder: 'bbbbbbbb' });
        });
    });

    describe('limits', () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        const create = (ws: Sock, ip: string) => since(ws, () => handleMessage(ws, msg({ type: 'CREATE_SESSION' }), ip));
        const joinFrom = (ip: string, code: string) => {
            const ws = fakeSocket();
            handleMessage(ws, msg({ type: 'JOIN_SESSION', code }), ip);
            return ws.sent[0];
        };
        const codeFrom = (ip: string) => {
            const [created] = create(fakeSocket(), ip);
            if (created.type !== 'SESSION_CREATED') throw new Error('expected SESSION_CREATED');
            return created.code;
        };

        it('defaults to 10 creates, 30 joins and 10 failed joins per address per minute', () => {
            expect([CREATE_LIMIT, JOIN_LIMIT, FAILED_JOIN_LIMIT]).toEqual([10, 30, 10]);
            expect([MESSAGE_RATE, MESSAGE_BURST]).toEqual([50, 200]);
        });

        it('refuses CREATE_SESSION past the per-address limit, and not for other addresses', () => {
            vi.useFakeTimers();
            const ws = fakeSocket();
            for (let i = 0; i < CREATE_LIMIT; i++) expect(create(ws, '1.1.1.1')[0].type).toBe('SESSION_CREATED');
            expect(create(ws, '1.1.1.1')).toEqual([{ type: 'RATE_LIMITED', retryAfterMs: 60_000 / CREATE_LIMIT }]);
            expect(create(ws, '2.2.2.2')[0].type).toBe('SESSION_CREATED');
            vi.advanceTimersByTime(60_000 / CREATE_LIMIT);
            expect(create(ws, '1.1.1.1')[0].type).toBe('SESSION_CREATED');
        });

        it('denies joins past the per-address limit', () => {
            const codes = Array.from({ length: 4 }, () => codeFrom('creator')); // room for 32
            for (let i = 0; i < JOIN_LIMIT; i++) expect(joinFrom('3.3.3.3', codes[i % 4]).type).toBe('JOINED');
            expect(joinFrom('3.3.3.3', codes[3])).toEqual({ type: 'RATE_LIMITED', retryAfterMs: 2000 });
            expect(joinFrom('4.4.4.4', codes[3]).type).toBe('JOINED');
        });

        it('after too many failed joins, refuses every join and resume from that address, even with a real code', () => {
            vi.useFakeTimers();
            const code = codeFrom('creator');
            const a = join(code);
            for (let i = 0; i < FAILED_JOIN_LIMIT; i++) expect(joinFrom('5.5.5.5', 'ZZZZZZ')).toEqual({ type: 'SESSION_NOT_FOUND' });
            const limited = { type: 'RATE_LIMITED', retryAfterMs: 60_000 / FAILED_JOIN_LIMIT };
            expect(joinFrom('5.5.5.5', code)).toEqual(limited);
            const resumer = fakeSocket();
            handleMessage(resumer, msg({ type: 'RESUME_SESSION', code, peerId: a.id, resumeToken: a.token, holding: false }), '5.5.5.5');
            expect(resumer.sent).toEqual([limited]);
            expect(joinFrom('6.6.6.6', code).type).toBe('JOINED');

            vi.advanceTimersByTime(60_000 / FAILED_JOIN_LIMIT);
            expect(joinFrom('5.5.5.5', code).type).toBe('JOINED');
        });

        it('counts a wrong resume token as a failed join', () => {
            const { code, peers: [a] } = group(1);
            for (let i = 0; i < FAILED_JOIN_LIMIT; i++) {
                const ws = fakeSocket();
                handleMessage(ws, msg({ type: 'RESUME_SESSION', code, peerId: a.id, resumeToken: 'x'.repeat(22), holding: false }), '7.7.7.7');
                expect(ws.sent).toEqual([{ type: 'RESUME_FAILED' }]);
            }
            expect(joinFrom('7.7.7.7', code).type).toBe('RATE_LIMITED');
        });

        it('charges a restore as a join, but not a plain resume', () => {
            const { code, peers: [a] } = group(1);
            handleClose(a.ws, 1006);
            const restore = (i: number) => {
                const ws = fakeSocket();
                const restoredCode = `RS${String(i).padStart(4, '0').replace(/\d/g, (d) => 'ABCDEFGHJK'[Number(d)])}`;
                handleMessage(ws, msg({ type: 'RESUME_SESSION', code: restoredCode, peerId: 'aaaaaaaa', resumeToken: 'a'.repeat(22), holding: false }), '8.8.8.8');
                return ws.sent[0];
            };
            for (let i = 0; i < JOIN_LIMIT; i++) expect(restore(i)).toEqual({ type: 'RESUMED', connect: [] });
            expect(restore(JOIN_LIMIT).type).toBe('RATE_LIMITED');

            const a2 = fakeSocket();
            handleMessage(a2, msg({ type: 'RESUME_SESSION', code, peerId: a.id, resumeToken: a.token, holding: false }), '8.8.8.8');
            expect(a2.sent[0]).toEqual({ type: 'RESUMED', connect: [] });
        });

        it('closes a socket that sends more than its message budget (1008), and ignores it after', () => {
            vi.useFakeTimers(); // no refill during the test
            const { peers: [a, b] } = group(2); // a has sent one message: JOIN_SESSION
            for (let i = 0; i < MESSAGE_BURST - 2; i++) handleMessage(a.ws, msg({ type: 'PONG' }));
            expect(a.ws.closedWith).toBeNull();
            handleMessage(a.ws, msg({ type: 'OFFER', to: b.id, sdp: {} }));
            expect(b.ws.sent.at(-1)?.type).toBe('OFFER');
            handleMessage(a.ws, msg({ type: 'OFFER', to: b.id, sdp: {} }));
            expect(a.ws.closedWith).toBe(1008);
            expect(b.ws.sent.filter((m) => m.type === 'OFFER')).toHaveLength(1);
        });
    });

    it('ignores invalid JSON and non-object messages', () => {
        const ws = fakeSocket();
        expect(() => handleMessage(ws, '{not json')).not.toThrow();
        expect(() => handleMessage(ws, 'null')).not.toThrow();
        expect(ws.sent).toEqual([]);
    });
});
