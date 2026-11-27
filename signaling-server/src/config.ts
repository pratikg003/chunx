// Server limits, overridable through environment variables.

function positiveInt(value: string | undefined, fallback: number): number {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Most members a session can hold at once. */
export const MAX_PEERS = positiveInt(process.env.MAX_PEERS, 8);

/** How long a session with no members survives before it is deleted. */
export const SESSION_TTL_MS = positiveInt(process.env.SESSION_TTL_MS, 60_000);
