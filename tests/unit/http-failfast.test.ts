/**
 * MCP_TRANSPORT=http fail-fast (Wave 3a / C7).
 *
 * The old Stage 6 stub (`src/http.ts`) was deleted as dead code. The real
 * guard lives in `src/index.ts`: config surfaces the flag, and the entrypoint
 * refuses to start with actionable guidance. We assert the actual spawned
 * process path (the same way the stdio e2e exercises dist/index.js), never a
 * deleted module.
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
  it("dist/index.js exits 1 with migration guidance and never starts a server", () => {
    const result = spawnSync(process.execPath, [serverEntry], {
      env: { PATH: process.env.PATH ?? "", MCP_TRANSPORT: "http", NODE_ENV: "test" },
      encoding: "utf8",
      timeout: 10_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("MCP_TRANSPORT=http is not implemented in v1.0.0");
    expect(result.stderr).toContain("Run with stdio (default)");
    expect(result.stderr).toContain("docs/architecture.md");
    // stdout is protocol-owned: no MCP frames may be emitted on a rejected boot.
    expect(result.stdout).toBe("");
  }, 20_000);
});
