import { createServer, type IncomingMessage, type Server } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { ALLOWED_ORIGINS, MAX_PAYLOAD, TRUST_PROXY } from './config';
import { handleMessage, handleClose, resetLimits } from './relay';
import { send } from './send';
import { resetAll } from './sessionManager';

export interface ServerOptions {
    /** Largest message accepted; a bigger one closes the socket with 1009. */
    maxPayload: number;
    /** Origins allowed to connect; empty allows all. */
    allowedOrigins: string[];
    /** Reverse proxies in front of the server (see TRUST_PROXY in config.ts). */
    trustProxy: number;
    /** POST /__test/restart, for the e2e tests. */
    e2eHooks: boolean;
}

const DEFAULTS: ServerOptions = {
    maxPayload: MAX_PAYLOAD,
    allowedOrigins: ALLOWED_ORIGINS,
    trustProxy: TRUST_PROXY,
    e2eHooks: process.env.E2E_HOOKS === '1',
};

/** How often the server pings every socket; one that missed the last ping is terminated. */
const HEARTBEAT_INTERVAL = 30_000;

/** The client's IP address: the socket's peer, or with `trustProxy` hops, the matching X-Forwarded-For entry. */
export function clientIp(req: IncomingMessage, trustProxy: number): string {
    const direct = req.socket.remoteAddress ?? 'unknown';
    if (trustProxy <= 0) return direct;
    const header = req.headers['x-forwarded-for'];
    const list = (Array.isArray(header) ? header.join(',') : header ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    // Each proxy appends the address it saw; the last `trustProxy` entries are trustworthy.
    return list[list.length - trustProxy] ?? direct;
}

export function originAllowed(origin: string | undefined, allowed: string[]): boolean {
    return allowed.length === 0 || (origin !== undefined && allowed.includes(origin));
}

/** The HTTP server (health check) with the signaling WebSocket server on it. Call `listen` on it. */
export function createSignalingServer(options: Partial<ServerOptions> = {}): { httpServer: Server; wss: WebSocketServer } {
    const opts = { ...DEFAULTS, ...options };

    // For the e2e tests only: POST /__test/restart?downMs=N behaves like a
    // restart. It forgets every session and rate limit, closes every socket
    // and refuses new ones for N ms.
    let downUntil = 0;

    const httpServer = createServer((req, res) => {
        if (req.url === '/health') {
            res.writeHead(200);
            res.end('ok');
            return;
        }
        if (opts.e2eHooks && req.method === 'POST' && req.url?.startsWith('/__test/restart')) {
            const downMs = Number(new URL(req.url, 'http://x').searchParams.get('downMs')) || 0;
            downUntil = Date.now() + downMs;
            resetAll(); // first, so the sockets' close events find no members
            resetLimits();
            wss.clients.forEach((ws) => ws.terminate());
            res.writeHead(200);
            res.end('restarted');
            return;
        }
        res.writeHead(404);
        res.end();
    });

    const wss = new WebSocketServer({
        server: httpServer,
        maxPayload: opts.maxPayload,
        verifyClient: (info, done) => {
            if (Date.now() < downUntil) return done(false, 503);
            if (!originAllowed(info.origin || undefined, opts.allowedOrigins)) return done(false, 403);
            done(true);
        },
    });

    const heartbeat = setInterval(() => {
        wss.clients.forEach((ws) => {
            if ((ws as any)._isAlive === false) {
                ws.terminate(); // Kill dead connection
                return;
            }
            (ws as any)._isAlive = false; // Mark as potentially dead until PONG (relay.ts)
            send(ws, { type: 'PING' });
        });
    }, HEARTBEAT_INTERVAL);
    heartbeat.unref();
    wss.on('close', () => clearInterval(heartbeat));

    wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
        (ws as any)._isAlive = true; // Initially alive
        const ip = clientIp(req, opts.trustProxy);

        ws.on('message', (data) => {
            handleMessage(ws, data.toString(), ip);
        });

        // A message over maxPayload closes the socket with 1009, which (like
        // any unexpected close) starts the member's grace period.
        ws.on('close', (code) => {
            handleClose(ws, code);
        });

        ws.on('error', (err) => {
            console.error('WebSocket error:', err.message);
            // Don't crash the server — just log it
        });
    });

    return { httpServer, wss };
}
