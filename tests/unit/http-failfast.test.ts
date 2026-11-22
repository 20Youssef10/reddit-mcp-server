/**
 * MCP_TRANSPORT=http fail-fast (Wave 3a / C7, updated for Stage 6).
 *
 * Streamable HTTP is now implemented: `src/index.ts` opts into full HTTP
 * validation via `loadConfig(env, { requireHttpConfig: true })` and boots
 * `startHttpServer`. An incomplete HTTP configuration still fails fast at
 * startup with ONE aggregated, actionable ConfigError on stderr. We assert the
 * actual spawned process path (the same way the stdio e2e exercises
 * dist/index.js).
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/index.js";

const serverEntry = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "dist",
  "index.js",
);

describe("MCP_TRANSPORT=http fail-fast", () => {
  it("config surfaces the flag; the entrypoint (not config) owns the guard", () => {
    expect(loadConfig({ MCP_TRANSPORT: "http" }).transport).toBe("http");
    expect(() => loadConfig({ MCP_TRANSPORT: "grpc" })).toThrow(/MCP_TRANSPORT/);
  });

  // Spawning dist/index.js can exceed Vitest's 5000ms default under CI load
  // (observed 8254ms). Keep the child timeout generous and give the test its
  // own budget so a slow boot cannot flake the suite (matches e2e-stdio's 30s).
  it("dist/index.js exits 1 with one aggregated config error and never starts a server", () => {
    const result = spawnSync(process.execPath, [serverEntry], {
      env: { PATH: process.env.PATH ?? "", MCP_TRANSPORT: "http", NODE_ENV: "test" },
      encoding: "utf8",
      timeout: 10_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Invalid HTTP transport configuration (MCP_TRANSPORT=http)");
    // All four missing requirements are reported in a single pass.
    expect(result.stderr).toContain("MCP_PUBLIC_URL is required");
    expect(result.stderr).toContain("MCP_OAUTH_ISSUER is required");
    expect(result.stderr).toContain("MCP_OAUTH_AUDIENCE is required");
    expect(result.stderr).toContain("A token key is required");
    // stdout is protocol-owned: no MCP frames may be emitted on a rejected boot.
    expect(result.stdout).toBe("");
  }, 20_000);
});
