import { WebSocket } from 'ws';
import type { ServerMessage } from './protocol';

// Helper function to send messages from the server to the client
export function send(ws: WebSocket, message: ServerMessage) {
    if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(message));
    }
}
