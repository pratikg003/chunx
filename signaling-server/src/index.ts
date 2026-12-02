import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { handleMessage, handleClose } from './relay';
import { send } from './send';
import { resetAll } from './sessionManager';


const PORT = process.env.PORT ?? 8081;

// For the e2e tests only: POST /__test/restart?downMs=N behaves like a
// restart. It forgets every session, closes every socket and refuses new
// ones for N ms.
const E2E_HOOKS = process.env.E2E_HOOKS === '1';
let downUntil = 0;

// 1. Basic HTTP Server (for health checks / deployment)
const httpServer = createServer((req, res) => {
    if (req.url === '/health') {
        res.writeHead(200);
        res.end('ok');
        return;
    }
    if (E2E_HOOKS && req.method === 'POST' && req.url?.startsWith('/__test/restart')) {
        const downMs = Number(new URL(req.url, 'http://x').searchParams.get('downMs')) || 0;
        downUntil = Date.now() + downMs;
        resetAll(); // first, so the sockets' close events find no members
        wss.clients.forEach((ws) => ws.terminate());
        res.writeHead(200);
        res.end('restarted');
        return;
    }
    res.writeHead(404);
    res.end();
});

// 2. WebSocket Server
const wss = new WebSocketServer({
    server: httpServer,
    verifyClient: (_info, done) => (Date.now() < downUntil ? done(false, 503) : done(true)),
});

// 3. Heartbeat Logic (Detect Dead Connections)
const HEARTBEAT_INTERVAL = 30_000; // 30 seconds

const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
        if ((ws as any)._isAlive === false) {
            ws.terminate(); // Kill dead connection
            return;
        }
        (ws as any)._isAlive = false; // Mark as potentially dead until PONG
        send(ws, { type: 'PING' });
    });
}, HEARTBEAT_INTERVAL);

wss.on('close', () => clearInterval(heartbeat));

// 4. Connection Handling
wss.on('connection', (ws: WebSocket) => {
    (ws as any)._isAlive = true; // Initially alive

    ws.on('message', (data) => {
        handleMessage(ws, data.toString());
    });

    ws.on('close', (code) => {
        handleClose(ws, code);
    });

    ws.on('error', (err) => {
        console.error('WebSocket error:', err.message);
        // Don't crash the server — just log it
    });
});

httpServer.listen(PORT, () => {
    console.log(`📡 Signaling server running on ws://localhost:${PORT}`);
})