/**
 * Rate limiter (plan §10.3 reddit/rate-limit.ts):
 * - token bucket at the configured QPM (default 60, ceiling 100)
 * - adaptive: honours X-Ratelimit-Remaining/Reset feedback and Retry-After on 429
 * - circuit breaker: N consecutive 5xx/network failures open the circuit
 *   for a cooldown; typed errors instead of hammering Reddit
 * All waits are injectable for deterministic tests.
 */

import { RedditError } from "./errors.js";

export interface RateLimiterOptions {
  qpm: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Max time a single acquire() may wait before failing. */
  maxWaitMs?: number;
}

export interface RateLimitFeedback {
  used?: number | null;
  remaining?: number | null;
  reset?: number | null;
}

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 30_000;
const MAX_BACKOFF_MS = 8_000;

export class RateLimiter {
  private readonly qpm: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxWaitMs: number;

  /** Token bucket state: tokens (capacity = qpm), refill rate = qpm/60 per sec. */
  private tokens: number;
  private lastRefill: number;

  /** Circuit breaker state. */
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;

  constructor(options: RateLimiterOptions) {
    if (options.qpm < 1 || options.qpm > 100) {
      throw new RedditError({
        code: "CONFIG_MISSING",
        message: `Rate limit must be between 1 and 100 QPM (got ${options.qpm}).`,
      });
    }
    this.qpm = options.qpm;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.maxWaitMs = options.maxWaitMs ?? 60_000;
    this.tokens = options.qpm;
    this.lastRefill = this.now();
  }

  /** Refill tokens according to elapsed time; returns current token count. */
  private refill(): number {
    const now = this.now();
    const elapsed = now - this.lastRefill;
    if (elapsed <= 0) return this.tokens;
    const refillRatePerMs = this.qpm / 60_000;
    this.tokens = Math.min(this.qpm, this.tokens + elapsed * refillRatePerMs);
    this.lastRefill = now;
    return this.tokens;
  }

  /** Wait until a token is available. Throws if the circuit is open. */
  async acquire(): Promise<void> {
    this.assertCircuitClosed();
    for (;;) {
      const tokens = this.refill();
      if (tokens >= 1) {
        this.tokens = tokens - 1;
        return;
      }
      const deficit = 1 - tokens;
      const waitMs = Math.ceil((deficit / (this.qpm / 60_000)) + 1);
      if (waitMs > this.maxWaitMs) {
        throw new RedditError({
          code: "RATE_LIMITED",
          message: `Local rate budget exhausted (${this.qpm} QPM). The next request needs ~${waitMs}ms of bucket refill; reduce request volume.`,
          retryAfterMs: waitMs,
        });
      }
      await this.sleep(Math.min(waitMs, 250));
    }
  }

  /** Feed X-Ratelimit-* response headers into the budget. */
  recordRateLimitFeedback(feedback: RateLimitFeedback): void {
    if (feedback.remaining === null || feedback.remaining === undefined) return;
    // Trust Reddit's remaining count when it is lower than our bucket.
    if (feedback.remaining < this.tokens) {
      this.tokens = Math.max(0, feedback.remaining);
    }
  }

  /** A 429 was received (after retries): drain the bucket and back off. */
  report429(retryAfterSeconds?: number | null): void {
    this.tokens = 0;
    this.lastRefill = this.now();
    if (retryAfterSeconds && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
      // Model the Retry-After by treating the refill clock as restarting:
      // tokens stay 0 until retryAfter seconds of refill accrue.
      const waitMs = retryAfterSeconds * 1000;
      const refillNeeded = waitMs * (this.qpm / 60_000);
      this.tokens = -refillNeeded; // must refill past the deficit first
    }
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
  }

  recordFailure(): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      this.circuitOpenUntil = this.now() + CIRCUIT_COOLDOWN_MS;
    }
  }

  private assertCircuitClosed(): void {
    if (this.circuitOpenUntil > this.now()) {
      const waitMs = this.circuitOpenUntil - this.now();
      throw new RedditError({
        code: "UNAVAILABLE",
        message: `Circuit breaker open after repeated Reddit failures; pausing requests for ~${Math.ceil(waitMs / 1000)}s.`,
        retryAfterMs: waitMs,
      });
    }
    if (this.circuitOpenUntil !== 0 && this.circuitOpenUntil <= this.now()) {
      // Cooldown elapsed: half-open, allow attempts again.
      this.circuitOpenUntil = 0;
      this.consecutiveFailures = 0;
    }
  }
}

/** Jittered exponential backoff delay for retry attempt n (0-based). */
export function backoffDelayMs(attempt: number, retryAfterMs?: number | null): number {
  const base = Math.min(MAX_BACKOFF_MS, 250 * 2 ** attempt);
  const jitter = base * (0.7 + Math.random() * 0.6); // ±30%
  if (retryAfterMs !== undefined && retryAfterMs !== null && retryAfterMs > 0) {
    return Math.min(Math.max(retryAfterMs, 100), 60_000);
  }
  return Math.round(jitter);
}
