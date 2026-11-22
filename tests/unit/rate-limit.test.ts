import { describe, expect, it, vi } from "vitest";
import { RateLimiter, backoffDelayMs } from "../../src/reddit/rate-limit.js";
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
