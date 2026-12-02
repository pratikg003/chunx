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
