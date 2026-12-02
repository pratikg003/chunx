import type { AddressInfo } from 'net';
import type { IncomingMessage, Server } from 'http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, type WebSocketServer } from 'ws';
import { ALLOWED_ORIGINS, MAX_PAYLOAD, TRUST_PROXY } from './config';
import { clientIp, createSignalingServer, originAllowed, type ServerOptions } from './server';

// A real server on a free port, with real sockets: maxPayload and the
// Origin check are enforced by `ws` itself.

let running: { httpServer: Server; wss: WebSocketServer } | null = null;

afterEach(async () => {
    if (!running) return;
    const { httpServer, wss } = running;
    running = null;
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await new Promise((resolve) => httpServer.close(resolve));
});

async function start(opts: Partial<ServerOptions>): Promise<string> {
    running = createSignalingServer({ e2eHooks: false, ...opts });
    const { httpServer } = running;
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    return `ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
}

function connect(url: string, origin?: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, origin ? { origin } : {});
        ws.once('open', () => resolve(ws));
        ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
        ws.once('error', reject);
    });
}

const nextMessage = (ws: WebSocket) => new Promise<unknown>((resolve) => ws.once('message', (d) => resolve(JSON.parse(d.toString()))));
const closeCode = (ws: WebSocket) => new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));

describe('signaling server', () => {
    it('defaults to a 64 KB maxPayload, every origin allowed and no trusted proxy', () => {
        expect(MAX_PAYLOAD).toBe(64 * 1024);
        expect(ALLOWED_ORIGINS).toEqual([]);
        expect(TRUST_PROXY).toBe(0);
    });

    it('closes a socket that sends a message over maxPayload (1009)', async () => {
        const url = await start({ maxPayload: 1024 });
        const ws = await connect(url);
        ws.send(JSON.stringify({ type: 'CREATE_SESSION' }));
        expect(await nextMessage(ws)).toMatchObject({ type: 'SESSION_CREATED' });

        const closed = closeCode(ws);
        ws.send(JSON.stringify({ type: 'CREATE_SESSION', pad: 'x'.repeat(1024) }));
        expect(await closed).toBe(1009);
    });

    it('refuses an origin that is not allowed, or none, when ALLOWED_ORIGINS is set', async () => {
        const url = await start({ allowedOrigins: ['https://chunx.example'] });
        const ok = await connect(url, 'https://chunx.example');
        ok.close();
        await expect(connect(url, 'https://evil.example')).rejects.toThrow('HTTP 403');
        await expect(connect(url)).rejects.toThrow('HTTP 403');
    });

    it('lets every origin in when ALLOWED_ORIGINS is empty', async () => {
        const url = await start({ allowedOrigins: [] });
        (await connect(url, 'https://anything.example')).close();
        (await connect(url)).close();
    });
});

describe('originAllowed', () => {
    it('matches whole origins only', () => {
        expect(originAllowed('https://a.example', [])).toBe(true);
        expect(originAllowed(undefined, [])).toBe(true);
        expect(originAllowed('https://a.example', ['https://a.example', 'http://localhost:3000'])).toBe(true);
        expect(originAllowed('https://a.example.evil', ['https://a.example'])).toBe(false);
        expect(originAllowed(undefined, ['https://a.example'])).toBe(false);
    });
});

describe('clientIp', () => {
    const req = (forwarded?: string | string[]) =>
        ({ socket: { remoteAddress: '10.0.0.1' }, headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded } }) as unknown as IncomingMessage;

    it('ignores X-Forwarded-For unless a proxy is trusted', () => {
        expect(clientIp(req('1.2.3.4'), 0)).toBe('10.0.0.1');
    });

    it('takes the entry the trusted proxies added, not what the client wrote', () => {
        // The client claimed 6.6.6.6; the one proxy appended the address it saw.
        expect(clientIp(req('6.6.6.6, 1.2.3.4'), 1)).toBe('1.2.3.4');
        // Two proxies: the outer one saw the client, the inner one saw the outer proxy.
        expect(clientIp(req('6.6.6.6, 1.2.3.4, 172.16.0.9'), 2)).toBe('1.2.3.4');
        expect(clientIp(req(['6.6.6.6', '1.2.3.4']), 1)).toBe('1.2.3.4');
    });

    it('falls back to the socket address when the header is missing or too short', () => {
        expect(clientIp(req(), 1)).toBe('10.0.0.1');
        expect(clientIp(req('1.2.3.4'), 2)).toBe('10.0.0.1');
    });
});
