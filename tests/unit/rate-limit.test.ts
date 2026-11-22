import { describe, expect, it, vi } from "vitest";
import { RateLimiter, TwoTierRateLimiter, backoffDelayMs } from "../../src/reddit/rate-limit.js";
import { RedditError } from "../../src/reddit/errors.js";

describe("rate limiter (FR-13, §10.5)", () => {
  it("admits requests while the bucket has tokens", async () => {
    const limiter = new RateLimiter({ qpm: 60, sleep: async () => {} });
    await expect(limiter.acquire()).resolves.toBeUndefined();
    await expect(limiter.acquire()).resolves.toBeUndefined();
  });

  it("waits for refill when the bucket is drained (60 QPM = 1 token/s)", async () => {
    let now = 0;
    const sleep = vi.fn(async (_ms: number) => {
      now += 1_000; // each simulated sleep advances 1s
    });
    const limiter = new RateLimiter({ qpm: 60, now: () => now, sleep });
    for (let i = 0; i < 60; i += 1) await limiter.acquire();
    await limiter.acquire(); // bucket empty -> sleeps, refill accrues
    expect(sleep).toHaveBeenCalled();
  });

  it("feeds X-Ratelimit-Remaining into the bucket (adaptive)", async () => {
    let now = 0;
    let waited = false;
    const limiter = new RateLimiter({
      qpm: 60,
      now: () => now,
      sleep: async (ms) => {
        waited = true;
        now += ms;
      },
    });
    limiter.recordRateLimitFeedback({ remaining: 1, used: 59, reset: 60 });
    await limiter.acquire();
    await limiter.acquire(); // must have waited for refill past the recorded remaining
    expect(waited).toBe(true);
  });

  it("429 drains the bucket and models Retry-After as a refill deficit", async () => {
    let now = 0;
    let waitedMs = 0;
    const limiter = new RateLimiter({
      qpm: 60,
      now: () => now,
      sleep: async (ms) => {
        waitedMs += ms;
        now += ms;
      },
      maxWaitMs: 120_000,
    });
    limiter.report429(60); // Reddit says wait 60s
    await limiter.acquire(); // must wait through the modelled Retry-After
    expect(waitedMs).toBeGreaterThan(10_000);
  });

  it("circuit breaker opens after 5 consecutive failures and recovers after cooldown", async () => {
    let now = 0;
    const limiter = new RateLimiter({ qpm: 60, now: () => now, sleep: async () => {} });
    for (let i = 0; i < 5; i += 1) limiter.recordFailure();
    await expect(limiter.acquire()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const error = (await limiter.acquire().catch((e: unknown) => e)) as RedditError;
    expect(error).toBeInstanceOf(RedditError);
    expect(error.code).toBe("UNAVAILABLE");
    expect(error.message).toContain("Circuit breaker open");
    now += 31_000; // cooldown elapsed -> half-open
    await expect(limiter.acquire()).resolves.toBeUndefined();
  });

  it("success resets the failure counter", async () => {
    const limiter = new RateLimiter({ qpm: 60, sleep: async () => {} });
    for (let i = 0; i < 4; i += 1) limiter.recordFailure();
    limiter.recordSuccess();
    limiter.recordFailure();
    limiter.recordFailure();
    limiter.recordFailure();
    limiter.recordFailure(); // 4 since last success — still closed
    await expect(limiter.acquire()).resolves.toBeUndefined();
  });

  it("rejects QPM outside 1..100", () => {
    expect(() => new RateLimiter({ qpm: 0 })).toThrow();
    expect(() => new RateLimiter({ qpm: 101 })).toThrow();
  });

  it("backoff delays grow with attempts and respect Retry-After", () => {
    expect(backoffDelayMs(0)).toBeLessThanOrEqual(250 * 1.3);
    expect(backoffDelayMs(3)).toBeLessThanOrEqual(8_000);
    expect(backoffDelayMs(0, 30_000)).toBe(30_000);
    expect(backoffDelayMs(2, 90_000)).toBe(60_000);
  });
});

describe("Stage 6 two-tier limiter", () => {
  it("rejects an out-of-range per-user QPM", () => {
    expect(() => new TwoTierRateLimiter({ globalQpm: 80, perUserQpm: 0 })).toThrow();
    expect(() => new TwoTierRateLimiter({ globalQpm: 80, perUserQpm: 101 })).toThrow();
    expect(() => new TwoTierRateLimiter({ globalQpm: 101, perUserQpm: 25 })).toThrow();
  });

  it("every call (app-only included) passes the global bucket first", async () => {
    const limiter = new TwoTierRateLimiter({
      globalQpm: 2,
      perUserQpm: 25,
      sleep: async () => {},
      maxWaitMs: 1,
    });
    await limiter.acquire(); // app-only: no principal
    await limiter.acquire();
    await expect(limiter.acquire()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(limiter.perUserBucketCount).toBe(0); // app-only created no per-user bucket
  });

  it("feedback and 429 update BOTH the global and the named user's bucket", () => {
    const limiter = new TwoTierRateLimiter({ globalQpm: 60, perUserQpm: 30, now: () => 0, sleep: async () => {} });
    limiter.recordRateLimitFeedback({ remaining: 3 }, "u1");
    expect(limiter.tokens("u1").global).toBe(3);
    expect(limiter.tokens("u1").user).toBe(3);
    limiter.report429(60, "u1");
    expect(limiter.tokens("u1").global).toBeLessThan(0);
    expect(limiter.tokens("u1").user).toBeLessThan(0);
    // Another principal's bucket is untouched by u1's per-user drain.
    expect(limiter.tokens("u2").user).toBe(30);
  });

  it("circuit breaker is global: a failure opens the shared gate for all principals", async () => {
    const limiter = new TwoTierRateLimiter({ globalQpm: 60, perUserQpm: 30, sleep: async () => {} });
    for (let i = 0; i < 5; i += 1) limiter.recordFailure();
    await expect(limiter.acquire("u1")).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(limiter.acquire("u2")).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("N concurrent principals cannot exceed the aggregate global ceiling (<=1 token skew)", async () => {
    const GLOBAL = 10;
    const USERS = 5;
    const PER_USER = 10;
    // Frozen clock: no refill during the burst, so the global bucket cannot
    // admit more than its initial capacity no matter how many users call in.
    const limiter = new TwoTierRateLimiter({
      globalQpm: GLOBAL,
      perUserQpm: PER_USER,
      now: () => 0,
      sleep: async () => {},
      maxWaitMs: 1,
    });
    const calls: Array<Promise<void>> = [];
    for (let u = 0; u < USERS; u += 1) {
      for (let n = 0; n < PER_USER; n += 1) calls.push(limiter.acquire(`principal-${u}`));
    }
    const settled = await Promise.allSettled(calls);
    const admitted = settled.filter((r) => r.status === "fulfilled").length;
    expect(admitted).toBeLessThanOrEqual(GLOBAL + 1);
    expect(admitted).toBeGreaterThanOrEqual(GLOBAL - 1);
  });

  it("per-user fairness: a principal's own bucket can still throttle it", async () => {
    const limiter = new TwoTierRateLimiter({
      globalQpm: 100,
      perUserQpm: 2,
      now: () => 0,
      sleep: async () => {},
      maxWaitMs: 1,
    });
    await limiter.acquire("noisy");
    await limiter.acquire("noisy");
    await expect(limiter.acquire("noisy")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    // Global has room and a different principal is unaffected.
    await expect(limiter.acquire("quiet")).resolves.toBeUndefined();
  });
});
