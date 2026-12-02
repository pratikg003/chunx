import { describe, expect, it } from 'vitest';
import { Bucket, RateLimiter } from './rateLimit';

describe('Bucket', () => {
    it('allows a burst, then one token per refill period', () => {
        const b = new Bucket(3, 1000, 0);
        expect([b.take(0), b.take(0), b.take(0), b.take(0)]).toEqual([true, true, true, false]);
        expect(b.retryAfter(0)).toBe(1000);
        expect(b.take(999)).toBe(false);
        expect(b.retryAfter(999)).toBe(1);
        expect(b.take(1000)).toBe(true);
        // Refills up to the burst, never past it.
        expect(b.full(1_000_000)).toBe(true);
        expect([b.take(1_000_000), b.take(1_000_000), b.take(1_000_000), b.take(1_000_000)]).toEqual([true, true, true, false]);
    });
});

describe('RateLimiter', () => {
    it('keeps a bucket per key', () => {
        let now = 0;
        const limiter = new RateLimiter(2, () => now);
        expect([limiter.take('a'), limiter.take('a'), limiter.take('a')]).toEqual([true, true, false]);
        expect(limiter.has('a')).toBe(false);
        expect(limiter.retryAfter('a')).toBe(30_000);
        expect(limiter.has('b')).toBe(true); // has() doesn't take
        expect(limiter.take('b')).toBe(true);
        now = 30_000;
        expect(limiter.take('a')).toBe(true);
    });

    it('forgets buckets that have refilled, at most once a minute', () => {
        let now = 0;
        const limiter = new RateLimiter(10, () => now);
        for (let i = 0; i < 100; i++) limiter.take(`ip${i}`);
        expect(limiter.size).toBe(100);
        now = 60_000;
        limiter.take('fresh');
        expect(limiter.size).toBe(1);
    });
});
