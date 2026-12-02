/**
 * Token buckets: each key holds up to `burst` tokens and regains one every
 * `refillMs`. Taking a token fails when there is none. A bucket that has
 * refilled completely is forgotten, since it behaves exactly like a new one.
 */

export class Bucket {
    /**
     * When the bucket would be full again (GCRA's "theoretical arrival
     * time"). Each token taken moves it `refillMs` later; a token is there
     * as long as it stays within `burst` periods of now. No running float
     * total, so no rounding drift.
     */
    private fullAt: number;

    constructor(private readonly burst: number, private readonly refillMs: number, now: number) {
        this.fullAt = now;
    }

    take(now: number): boolean {
        if (this.retryAfter(now) > 0) return false;
        this.fullAt = Math.max(this.fullAt, now) + this.refillMs;
        return true;
    }

    /** Milliseconds until a token is available (0 if one is). */
    retryAfter(now: number): number {
        return Math.max(0, Math.ceil(Math.max(this.fullAt, now) + this.refillMs - this.burst * this.refillMs - now));
    }

    full(now: number): boolean {
        return this.fullAt <= now;
    }
}

export class RateLimiter {
    private readonly buckets = new Map<string, Bucket>();
    private lastSweep: number;

    /** `perMinute` tokens a minute per key, and at most `perMinute` at once. */
    constructor(private readonly perMinute: number, private readonly now: () => number = () => Date.now()) {
        this.lastSweep = now();
    }

    /** Takes a token for `key`; false if it has none. */
    take(key: string): boolean {
        return this.bucket(key).take(this.now());
    }

    /** True if `key` has a token, without taking it. */
    has(key: string): boolean {
        return (this.buckets.get(key)?.retryAfter(this.now()) ?? 0) === 0;
    }

    /** Milliseconds until `key` has a token (0 if it has one). */
    retryAfter(key: string): number {
        return this.buckets.get(key)?.retryAfter(this.now()) ?? 0;
    }

    /** Keys with a bucket, for tests. */
    get size(): number {
        return this.buckets.size;
    }

    reset() {
        this.buckets.clear();
    }

    private bucket(key: string): Bucket {
        const now = this.now();
        // Every bucket refills within a minute: sweep at most that often.
        if (now - this.lastSweep >= 60_000) {
            this.lastSweep = now;
            for (const [k, b] of this.buckets) if (b.full(now)) this.buckets.delete(k);
        }
        let b = this.buckets.get(key);
        if (!b) {
            b = new Bucket(this.perMinute, 60_000 / this.perMinute, now);
            this.buckets.set(key, b);
        }
        return b;
    }
}
