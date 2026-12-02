// Server limits, overridable through environment variables.

function positiveInt(value: string | undefined, fallback: number): number {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Most members a session can hold at once (members in their grace period count). */
export const MAX_PEERS = positiveInt(process.env.MAX_PEERS, 8);

/** How long a session with no members survives before it is deleted. */
export const SESSION_TTL_MS = positiveInt(process.env.SESSION_TTL_MS, 60_000);

/**
 * How long a member whose socket closed keeps its place (and the broadcast
 * lock) before the others get PEER_LEFT. Also how long a session recreated by
 * RESUME_SESSION after a server restart accepts its other members back.
 */
export const GRACE_MS = positiveInt(process.env.GRACE_MS, 15_000);

/** Most messages held for a member in its grace period; one more ends the grace at once. */
export const RESUME_QUEUE_MAX = positiveInt(process.env.RESUME_QUEUE_MAX, 256);

/** Most bytes held for a member in its grace period (JSON length); past that, too, the grace ends. */
export const RESUME_QUEUE_MAX_BYTES = positiveInt(process.env.RESUME_QUEUE_MAX_BYTES, 1024 * 1024);

/** Most sessions the server keeps at once; CREATE_SESSION and restores past it are refused. */
export const MAX_SESSIONS = positiveInt(process.env.MAX_SESSIONS, 10_000);

/** Largest WebSocket message accepted; a bigger one closes the socket (1009). An SDP is a few KB. */
export const MAX_PAYLOAD = positiveInt(process.env.MAX_PAYLOAD, 64 * 1024);

/** CREATE_SESSIONs per IP address per minute (also the burst). */
export const CREATE_LIMIT = positiveInt(process.env.CREATE_LIMIT, 10);

/** JOIN_SESSIONs, plus RESUME_SESSIONs that restore a session, per IP address per minute (also the burst). */
export const JOIN_LIMIT = positiveInt(process.env.JOIN_LIMIT, 30);

/**
 * Failed joins and resumes (unknown code, wrong token) per IP address per
 * minute (also the burst). Once used up, every join and resume from that
 * address is refused until it refills, so codes can't be enumerated.
 */
export const FAILED_JOIN_LIMIT = positiveInt(process.env.FAILED_JOIN_LIMIT, 10);

/** Messages one socket may send per second, and in a burst. Past that the socket is closed (1008). */
export const MESSAGE_RATE = positiveInt(process.env.MESSAGE_RATE, 50);
export const MESSAGE_BURST = positiveInt(process.env.MESSAGE_BURST, 200);

/**
 * Comma-separated origins (e.g. `https://chunx.example`) allowed to open a
 * socket. Empty (the default) allows every origin, for development. When
 * set, a socket without an Origin header is refused too.
 */
export const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

/**
 * Number of reverse proxies in front of the server. With N > 0 the client's
 * IP address is the Nth entry from the end of X-Forwarded-For (the one the
 * outermost trusted proxy saw); with 0 (the default) the header is ignored,
 * since a client can write anything in it.
 */
export const TRUST_PROXY = nonNegativeInt(process.env.TRUST_PROXY, 0);

function nonNegativeInt(value: string | undefined, fallback: number): number {
    const n = Number(value);
    return value !== undefined && value !== '' && Number.isInteger(n) && n >= 0 ? n : fallback;
}
