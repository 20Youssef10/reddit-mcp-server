import { defineConfig } from "vitest/config";

/**
 * The live suite is opt-in. Vitest applies `exclude` AFTER the CLI path
 * filter, so a static `tests/live/**` exclusion makes `vitest run tests/live`
 * report "No test files found" even when the caller explicitly asked for it.
 * Read the switch at config-load time and exclude live tests only on the
 * default run; `npm run test:live` sets REDDIT_LIVE_TESTS=1.
 */
const liveTestsEnabled = process.env.REDDIT_LIVE_TESTS === "1";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    exclude: liveTestsEnabled
      ? ["node_modules/**", "dist/**"]
      : ["tests/live/**", "node_modules/**", "dist/**"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Process entrypoints are exercised behaviourally by the spawned e2e
      // suite (tests/protocol/e2e-stdio.test.ts runs the built dist/index.js);
      // in-process coverage cannot see child processes, so index.ts stays
      // excluded. CLI commands are covered in-process by tests/unit/cli.test.ts.
      exclude: ["src/index.ts"],
      reporter: ["text", "json-summary", "text-summary"],
    },
    // Vitest 5 nests benchmark options under `test` (the former `test.bench`
    // key). This keeps `.bench.ts` files out of `vitest run` (whose include is
    // `tests/**/*.test.ts`) while `vitest bench` finds them here.
    benchmark: {
      include: ["tests/bench/**/*.bench.ts"],
      // Retain raw latency samples so custom reporters can compute p95
      // (tinybench 6 exposes p50/p75/p99 but not p95 directly).
      retainSamples: true,
    },
  },
});
