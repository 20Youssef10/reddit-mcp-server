/**
 * Rate-limiter benchmark / ceiling proof.
 *
 * Uses a virtual clock (no real sleeps) at 60, 100 and 200 QPM. The limiter
 * caps configuration at 100 QPM, so the 200 QPM request must be rejected at
 * construction; the 60/100 QPM limiters are drained first so the counted
 * grants measure steady refill throughput (not the initial token burst).
 * The suite also samples acquire() latency for the JSON p95 budget.
 */

import { expect, test } from "vitest";
import { RateLimiter } from "../../src/reddit/rate-limit.js";
import {
  formatLatency,
  measureLatency,
  p95BudgetMs,
  writeBenchResult,
} from "./helpers.js";

const LEVELS = [60, 100, 200] as const;
const WINDOW_MS = 60_000;
const HARD_CEILING_QPM = 100;

function virtualLimiter(qpm: number) {
  let now = 0;
  const limiter = new RateLimiter({
    qpm,
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  });
  return { limiter, clock: () => now };
}

/** Count grants over one virtual minute AFTER draining the initial burst. */
async function steadyMinuteGrants(qpm: number): Promise<number> {
  const { limiter, clock } = virtualLimiter(qpm);
  for (let i = 0; i < qpm; i += 1) await limiter.acquire();
  let grants = 0;
  let guard = 0;
  while (clock() < WINDOW_MS) {
    await limiter.acquire();
    grants += 1;
    guard += 1;
    if (guard > 10_000) throw new Error("virtual clock did not advance — limiter would hang");
  }
  return grants;
}

test("rate limiter: virtual-clock QPM ceiling (60/100/200)", async ({ bench }) => {
  const levels: Record<string, { rejected: boolean; grants: number }> = {};
  for (const qpm of LEVELS) {
    if (qpm > HARD_CEILING_QPM) {
      // 200 QPM is above the Reddit free-tier ceiling: the limiter refuses it.
      expect(() => new RateLimiter({ qpm })).toThrow(/1 and 100 QPM/);
      levels[`qpm${qpm}`] = { rejected: true, grants: 0 };
      continue;
    }
    const grants = await steadyMinuteGrants(qpm);
    expect(
      grants,
      `${qpm} QPM configuration must never grant more than the 100 QPM ceiling`,
    ).toBeLessThanOrEqual(Math.min(qpm, HARD_CEILING_QPM));
    levels[`qpm${qpm}`] = { rejected: false, grants };
  }

  const { limiter } = virtualLimiter(HARD_CEILING_QPM);
  for (let i = 0; i < HARD_CEILING_QPM; i += 1) await limiter.acquire();
  const stats = await measureLatency("rate-limit-acquire", () => limiter.acquire(), 300, 10);
  console.info(formatLatency(stats));
  const budget = p95BudgetMs();
  expect(stats.p95, `p95 must stay under ${budget}ms`).toBeLessThan(budget);
  writeBenchResult("rate-limit.json", { ...stats, levels, budgetMs: budget });

  const registration = bench("limiter.acquire (virtual clock, 100 QPM)", async () => {
    await limiter.acquire();
  });
  await registration.run();
});
