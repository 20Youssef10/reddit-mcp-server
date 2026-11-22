import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // The live suite is opt-in (REDDIT_LIVE_TESTS=1) and excluded from the default run.
    exclude: ["tests/live/**", "node_modules/**", "dist/**"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Process entrypoints are exercised behaviourally by the spawned e2e
      // suite (tests/protocol/e2e-stdio.test.ts runs the built dist/index.js);
      // in-process coverage cannot see child processes.
      exclude: ["src/index.ts", "src/cli.ts", "src/http.ts"],
      reporter: ["text", "json-summary", "text-summary"],
    },
  },
});
