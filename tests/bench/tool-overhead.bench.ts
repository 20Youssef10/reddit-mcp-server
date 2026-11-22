/**
 * Tool-call overhead benchmark: repeated reddit_get_subreddit /
 * reddit_list_posts calls through the full in-memory MCP server path with
 * replayed fixtures. Reports p50/p95/p99 and enforces p95 < 50ms locally
 * (1.5x on CI); the same numbers are written to JSON for bench:ci.
 */

import { expect, test } from "vitest";
import {
  createBenchHarness,
  formatLatency,
  measureLatency,
  p95BudgetMs,
  writeBenchResult,
} from "./helpers.js";

test("tool overhead: reddit_get_subreddit / reddit_list_posts", async ({ bench }) => {
  const harness = await createBenchHarness();
  const errors: unknown[] = [];
  try {
    let sequence = 0;
    const callTool = (index: number, tool: "reddit_get_subreddit" | "reddit_list_posts") =>
      harness.client.callTool({
        name: tool,
        arguments: { subreddit: `bench${index}` },
      });

    const stats = await measureLatency(
      "tool-overhead",
      async () => {
        const index = sequence;
        sequence += 1;
        const tool = index % 2 === 0 ? "reddit_get_subreddit" : "reddit_list_posts";
        const result = await callTool(index, tool);
        if (result.isError) errors.push(result.content);
      },
      300,
      20,
    );

    console.info(formatLatency(stats));
    expect(errors, "fixture-backed tool calls must not error").toHaveLength(0);
    const budget = p95BudgetMs();
    console.info(`tool-overhead p95 budget: ${budget}ms (50ms local, 1.5x CI)`);
    expect(stats.p95, `p95 must stay under ${budget}ms`).toBeLessThan(budget);
    writeBenchResult("tool-overhead.json", { ...stats, budgetMs: budget });

    // Register the same read path with tinybench so `vitest bench` also reports
    // throughput/hz. A bounded set of names keeps the response cache bounded.
    const registration = bench("reddit read tool call (in-memory, fixture replay)", async () => {
      const index = sequence++;
      const tool = index % 2 === 0 ? "reddit_get_subreddit" : "reddit_list_posts";
      return callTool(index % 100, tool);
    });
    await registration.run();
  } finally {
    await harness.close();
  }
});
