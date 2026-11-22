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

/**
 * The seam the REST client depends on. Both the legacy single-bucket
 * `RateLimiter` (stdio) and the Stage 6 `TwoTierRateLimiter` (HTTP) implement
 * it, so the two transports share one request path. `principalId` is optional:
 * the stdio path never supplies one and therefore keeps its exact behaviour.
 */
export interface RateLimitGate {
  /** Acquire one request slot. Global first; per-user after (when present). */
  acquire(principalId?: string): Promise<void>;
  /** X-Ratelimit-* feedback updates the global and (when present) per-user buckets. */
  recordRateLimitFeedback(feedback: RateLimitFeedback, principalId?: string): void;
  /** A 429 drains both buckets and models Retry-After as a refill deficit. */
  report429(retryAfterSeconds?: number | null, principalId?: string): void;
  /** Circuit breaker state is GLOBAL (Reddit health), never per-user. */
  recordSuccess(): void;
  recordFailure(): void;
}

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 30_000;
const MAX_BACKOFF_MS = 8_000;

export class RateLimiter implements RateLimitGate {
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

  /** Current token count after refill (read-only diagnostic for tests/metrics). */
  get availableTokens(): number {
    return this.refill();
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
  async acquire(_principalId?: string): Promise<void> {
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
  recordRateLimitFeedback(feedback: RateLimitFeedback, _principalId?: string): void {
    if (feedback.remaining === null || feedback.remaining === undefined) return;
    // Trust Reddit's remaining count when it is lower than our bucket.
    if (feedback.remaining < this.tokens) {
      this.tokens = Math.max(0, feedback.remaining);
    }
  }

  /** A 429 was received (after retries): drain the bucket and back off. */
  report429(retryAfterSeconds?: number | null, _principalId?: string): void {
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

export interface TwoTierRateLimiterOptions {
  /** Hard aggregate ceiling (Reddit caps per OAuth client ID). Must be <= 100. */
  globalQpm: number;
  /** Per-principal fairness budget. Must be <= 100. */
  perUserQpm: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxWaitMs?: number;
}

/**
 * Stage 6 two-tier limiter (multi-user HTTP).
 *
 * Every Reddit call — app-only included — first passes through ONE shared
 * global bucket (the OAuth-client-ID ceiling). Authenticated calls then pass
 * through a per-principal fairness bucket so a single noisy principal cannot
 * consume the whole global allowance. Anonymous/stdio callers supply no
 * principal id and therefore use the global-only path, byte-for-byte the same
 * as the legacy single `RateLimiter`.
 *
 * Circuit breaking is intentionally GLOBAL: a 5xx storm is Reddit being
 * unhealthy, not one user misbehaving, so no per-user circuit exists.
 */
export class TwoTierRateLimiter implements RateLimitGate {
  readonly global: RateLimiter;
  private readonly perUserQpm: number;
  private readonly clock: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly maxWaitMs: number;
  private readonly users = new Map<string, RateLimiter>();

  constructor(options: TwoTierRateLimiterOptions) {
    if (options.perUserQpm < 1 || options.perUserQpm > 100) {
      throw new RedditError({
        code: "CONFIG_MISSING",
        message: `Per-user rate limit must be between 1 and 100 QPM (got ${options.perUserQpm}).`,
      });
    }
    this.perUserQpm = options.perUserQpm;
    this.clock = options.now ?? Date.now;
    this.sleepFn = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.maxWaitMs = options.maxWaitMs ?? 60_000;
    // The global bucket enforces Reddit's hard client-ID ceiling (<= 100).
    this.global = new RateLimiter({
      qpm: options.globalQpm,
      now: this.clock,
      sleep: this.sleepFn,
      maxWaitMs: this.maxWaitMs,
    });
  }

  private userBucket(principalId: string): RateLimiter {
    let bucket = this.users.get(principalId);
    if (bucket === undefined) {
      bucket = new RateLimiter({
        qpm: this.perUserQpm,
        now: this.clock,
        sleep: this.sleepFn,
        maxWaitMs: this.maxWaitMs,
      });
      this.users.set(principalId, bucket);
    }
    return bucket;
  }

  async acquire(principalId?: string): Promise<void> {
    // GLOBAL FIRST, for every call including app-only. The synchronous
    // token decrement in RateLimiter.acquire is atomic in a single event loop,
    // so N concurrent principals cannot exceed globalQpm (modulo clock skew).
    await this.global.acquire();
    if (principalId !== undefined && principalId !== "") {
      await this.userBucket(principalId).acquire();
    }
  }

  recordRateLimitFeedback(feedback: RateLimitFeedback, principalId?: string): void {
    this.global.recordRateLimitFeedback(feedback);
    if (principalId !== undefined && principalId !== "") {
      this.userBucket(principalId).recordRateLimitFeedback(feedback);
    }
  }

  report429(retryAfterSeconds?: number | null, principalId?: string): void {
    this.global.report429(retryAfterSeconds);
    if (principalId !== undefined && principalId !== "") {
      this.userBucket(principalId).report429(retryAfterSeconds);
    }
  }

  recordSuccess(): void {
    this.global.recordSuccess();
  }

  recordFailure(): void {
    this.global.recordFailure();
  }

  /** Diagnostic count of live per-user buckets (tests + metrics). */
  get perUserBucketCount(): number {
    return this.users.size;
  }

  /** Diagnostic token counts for the global and one per-user bucket. */
  tokens(principalId?: string): { global: number; user?: number } {
    return {
      global: this.global.availableTokens,
      ...(principalId !== undefined ? { user: this.userBucket(principalId).availableTokens } : {}),
    };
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
