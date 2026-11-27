// Signaling server address. Set NEXT_PUBLIC_SIGNALING_URL to override; it is
// inlined at build time, so it must be read as a literal process.env access.
export const SIGNALING_URL =
    process.env.NEXT_PUBLIC_SIGNALING_URL || 'ws://localhost:8081'
