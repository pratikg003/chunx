import { describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { ServerMessage } from './protocol';

// MAX_SESSIONS is read when config.ts loads, so this file sets it first.
vi.stubEnv('MAX_SESSIONS', '2');
const { handleMessage } = await import('./relay');

function fakeSocket() {
    return {
        readyState: 1,
        OPEN: 1,
        sent: [] as ServerMessage[],
        send(data: string) {
            this.sent.push(JSON.parse(data));
        },
        close() {},
        terminate() {},
    } as unknown as WebSocket & { sent: ServerMessage[] };
}

describe('MAX_SESSIONS', () => {
    it('refuses CREATE_SESSION and restores once the server holds that many sessions', () => {
        const ws = fakeSocket();
        handleMessage(ws, JSON.stringify({ type: 'CREATE_SESSION' }), 'a');
        handleMessage(ws, JSON.stringify({ type: 'CREATE_SESSION' }), 'b');
        handleMessage(ws, JSON.stringify({ type: 'CREATE_SESSION' }), 'c');
        expect(ws.sent.map((m) => m.type)).toEqual(['SESSION_CREATED', 'SESSION_CREATED', 'RATE_LIMITED']);
        expect(ws.sent[2]).toEqual({ type: 'RATE_LIMITED', retryAfterMs: 60_000 });

        const resumer = fakeSocket();
        const resume = { type: 'RESUME_SESSION', code: 'ABCDEF', peerId: 'aaaaaaaa', resumeToken: 'a'.repeat(22), holding: false };
        handleMessage(resumer, JSON.stringify(resume), 'd');
        expect(resumer.sent).toEqual([{ type: 'RATE_LIMITED', retryAfterMs: 60_000 }]);
    });
});
