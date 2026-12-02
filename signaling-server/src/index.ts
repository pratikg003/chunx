import { createSignalingServer } from './server';

const PORT = process.env.PORT ?? 8081;

const { httpServer } = createSignalingServer();
httpServer.listen(PORT, () => {
    console.log(`📡 Signaling server running on ws://localhost:${PORT}`);
});
