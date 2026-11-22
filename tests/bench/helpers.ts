/**
 * Shared harness for the benchmark suites.
 *
 * Reuses the same deterministic seams as the protocol tests: the injected
 * fetch layer replays fixtures (tests/fixtures/mock-http.ts + reddit.ts) and a
 * real McpServer/Client pair is linked over the SDK's in-memory transport, so
 * the measured path is the production tool-call path — only the network is
 * replaced.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Client } from "@modelcontextprotocol/client";
import { loadConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logger.js";
import { buildDependencies, createMcpServerInstance } from "../../src/server.js";
import { createMockHttp, type MockRoute } from "../fixtures/mock-http.js";
import {
  listingFixture,
  postFixture,
  postListing,
  subredditFixture,
  tokenResponseFixture,
} from "../fixtures/reddit.js";

export const TOKEN_URL_SUBSTRING = "api/v1/access_token";

/** Base p95 budget. CI gets a documented 1.5x allowance for noisy runners. */
export const P95_BUDGET_MS = 50;
export const CI_MULTIPLIER = 1.5;
export const BENCH_RESULT_DIR =
  process.env.BENCH_RESULT_DIR ?? path.join("node_modules", ".cache", "bench");

export function p95BudgetMs(): number {
  return P95_BUDGET_MS * (process.env.CI ? CI_MULTIPLIER : 1);
}

/** Routes for the two read tools the overhead suite hammers. */
export const READ_ROUTES: MockRoute[] = [
  {
    method: "GET",
    // Unique subreddit names per iteration keep the response cache from
    // flattening the measured path into a pure cache hit.
    match: /\/r\/bench\d+\/about/,
    respond: () => ({
      status: 200,
      body: listingFixture([
        { kind: "t5", data: subredditFixture({ display_name: "bench" }) },
      ]),
    }),
  },
  {
    method: "GET",
    match: /\/r\/bench\d+\/hot/,
    respond: () => ({
      status: 200,
      body: postListing([postFixture({ id: "bench-post" })]),
    }),
  },
];

export interface BenchHarness {
  client: Client;
  close(): Promise<void>;
}

export async function createBenchHarness(): Promise<BenchHarness> {
  const dir = mkdtempSync(path.join(tmpdir(), "bench-harness-"));
  const authPath = path.join(dir, "auth.json");
  const auditPath = path.join(dir, "audit.jsonl");
  const config = loadConfig(
    {
      REDDIT_CLIENT_ID: "bench-client",
      REDDIT_CLIENT_SECRET: "bench-secret",
      REDDIT_ENABLE_WRITE: "true",
      REDDIT_ENABLE_INTERACTIONS: "true",
      REDDIT_ENABLE_MOD: "true",
      REDDIT_ENABLE_MESSAGES: "true",
      REDDIT_AUTH_FILE: authPath,
      REDDIT_AUDIT_LOG: auditPath,
    },
    { authFilePath: authPath, auditLogPath: auditPath },
  );
  const mock = createMockHttp([
    {
      method: "POST",
      match: TOKEN_URL_SUBSTRING,
      respond: () => ({ status: 200, body: tokenResponseFixture() }),
    },
    ...READ_ROUTES,
  ]);
  // Virtual clock: the limiter's QPM waits advance simulated time instead of
  // really sleeping, so thousands of fixture-backed calls stay deterministic
  // and fast (the limiter itself is measured in rate-limit.bench.ts).
  let virtualNow = 1_760_000_000_000;
  const deps = await buildDependencies({
    config,
    logger: createLogger("silent"),
    fetchImpl: mock.fetchImpl,
    now: () => virtualNow,
    sleep: async (ms: number) => {
      virtualNow += ms;
    },
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle: StdioServerHandle = serveStdio(() => createMcpServerInstance(deps), {
    transport: serverTransport,
    legacy: "serve",
  });
  const client = new Client(
    { name: "bench-harness", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(clientTransport);

  return {
    client,
    close: async () => {
      await client.close();
      await handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface LatencyStats {
  name: string;
  iterations: number;
  p50: number;
  p95: number;
  p99: number;
  mean: number;
  min: number;
  max: number;
}

function rank(sorted: number[], fraction: number): number {
  const index = Math.max(0, Math.ceil(fraction * sorted.length) - 1);
  return sorted[Math.min(index, sorted.length - 1)] ?? 0;
}

/**
 * Wall-clock percentile sampler. tinybench 6 exposes p50/p75/p99 but not p95,
 * so the budget metric is sampled directly here (nearest-rank percentiles).
 */
export async function measureLatency(
  name: string,
  fn: () => Promise<unknown>,
  iterations = 300,
  warmup = 20,
): Promise<LatencyStats> {
  for (let i = 0; i < warmup; i += 1) await fn();
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const total = samples.reduce((sum, value) => sum + value, 0);
  return {
    name,
    iterations,
    p50: rank(samples, 0.5),
    p95: rank(samples, 0.95),
    p99: rank(samples, 0.99),
    mean: total / samples.length,
    min: samples[0] ?? 0,
    max: samples[samples.length - 1] ?? 0,
  };
}

/** Persist a benchmark result for scripts/check-bench-budget.mjs. */
export function writeBenchResult(file: string, data: unknown): void {
  mkdirSync(BENCH_RESULT_DIR, { recursive: true });
  writeFileSync(path.join(BENCH_RESULT_DIR, file), `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

export function formatLatency(stats: LatencyStats): string {
  return (
    `${stats.name}: p50=${stats.p50.toFixed(3)}ms p95=${stats.p95.toFixed(3)}ms ` +
    `p99=${stats.p99.toFixed(3)}ms (${stats.iterations} iterations)`
  );
}
