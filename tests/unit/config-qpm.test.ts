/**
 * Stage 6 gap closures — HTTP QPM cross-validation and secret-free fatal boot.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig, validateHttpConfig } from "../../src/config/index.js";

/**
 * The fatal-startup test below must import the REAL src/index.ts so that its
 * production .catch() handler (redaction -> stderr -> exit 1) is what gets
 * asserted. Importing index.ts also evaluates its whole transitive transport /
 * dependency graph (MCP SDK, jose, adapter, services, tools registry, ...).
 * Under `vitest --coverage` with the parallel coverage workers that first-load
 * evaluation was measured at ~20s and flaked past the per-test timeout.
 *
 * When config validation fails -- exactly what this test provokes -- none of
 * those dependencies are ever *called*; only their modules are evaluated. So
 * stub them at the IO/transport boundary to keep the import cheap while leaving
 * config validation, logging and redaction fully real. The assertion is
 * unchanged: it still exercises index.ts's real startup-error path.
 */
vi.mock("@modelcontextprotocol/server/stdio", () => ({ serveStdio: vi.fn() }));
vi.mock("../../src/server.js", () => ({
  buildDependencies: vi.fn(),
  createMcpServerInstance: vi.fn(),
}));
vi.mock("../../src/http.js", () => ({ startHttpServer: vi.fn() }));

const validHttpEnv: Record<string, string> = {
  MCP_TRANSPORT: "http",
  MCP_PUBLIC_URL: "https://mcp.example.com/reddit",
  MCP_OAUTH_ISSUER: "https://issuer.example.com",
  MCP_OAUTH_AUDIENCE: "reddit-mcp-server",
  MCP_TOKEN_KEY: "0123456789abcdef0123456789abcdef",
};

describe("MCP_PER_USER_QPM <= MCP_GLOBAL_QPM cross-validation", () => {
  it("rejects a per-user budget above an explicitly set global budget", () => {
    let thrown: unknown;
    try {
      loadConfig(
        { ...validHttpEnv, MCP_GLOBAL_QPM: "20", MCP_PER_USER_QPM: "30" },
        { requireHttpConfig: true },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    const message = (thrown as Error).message;
    expect(message).toContain("Invalid HTTP transport configuration");
    expect(message).toContain("MCP_PER_USER_QPM (30)");
    expect(message).toContain("MCP_GLOBAL_QPM (20)");
    expect(message).toMatch(/must not exceed/);
    expect(message).toMatch(/lower the per-user budget or raise the global budget/);
  });

  it("accepts equal and smaller per-user budgets", () => {
    expect(() =>
      loadConfig(
        { ...validHttpEnv, MCP_GLOBAL_QPM: "30", MCP_PER_USER_QPM: "30" },
        { requireHttpConfig: true },
      ),
    ).not.toThrow();
    expect(() =>
      loadConfig(
        { ...validHttpEnv, MCP_GLOBAL_QPM: "50", MCP_PER_USER_QPM: "10" },
        { requireHttpConfig: true },
      ),
    ).not.toThrow();
  });

  it("only compares when BOTH budgets were explicitly configured", () => {
    // An implicit global default must not invalidate an explicit per-user value.
    expect(() =>
      loadConfig({ ...validHttpEnv, MCP_PER_USER_QPM: "90" }, { requireHttpConfig: true }),
    ).not.toThrow();
    expect(() =>
      loadConfig({ ...validHttpEnv, MCP_GLOBAL_QPM: "20" }, { requireHttpConfig: true }),
    ).not.toThrow();
    // Stdio never validates HTTP-only knobs at all.
    expect(() =>
      loadConfig({ MCP_GLOBAL_QPM: "10", MCP_PER_USER_QPM: "99" }),
    ).not.toThrow();
  });

  it("is enforced by the standalone validateHttpConfig entry point too", () => {
    const config = loadConfig(validHttpEnv);
    expect(() =>
      validateHttpConfig({
        ...config,
        globalQpm: 15,
        perUserQpm: 40,
        globalQpmExplicit: true,
        perUserQpmExplicit: true,
      }),
    ).toThrow(/MCP_PER_USER_QPM \(40\).*MCP_GLOBAL_QPM \(15\)/);
    expect(() =>
      validateHttpConfig({
        ...config,
        globalQpm: 40,
        perUserQpm: 15,
        globalQpmExplicit: true,
        perUserQpmExplicit: true,
      }),
    ).not.toThrow();
  });
});

const savedEnv = new Map<string, string | undefined>();
const envKeys = ["MCP_TRANSPORT", "REDDIT_CLIENT_SECRET", "REDDIT_TOOL_PROFILE"];

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of envKeys) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

describe("index.ts fatal startup error", () => {
  it("routes the message through redactSecrets: no secret on stderr, no stdout, exit 1", async () => {
    for (const key of envKeys) savedEnv.set(key, process.env[key]);
    const secretTail = "sk_live_ABCDEF1234567890";
    const secret = `Bearer ${secretTail}`;
    // The invalid enum is echoed verbatim into the ConfigError; the same
    // literal is also an env secret, exercising the literal-redaction path.
    process.env.MCP_TRANSPORT = "stdio";
    process.env.REDDIT_CLIENT_SECRET = secret;
    process.env.REDDIT_TOOL_PROFILE = secret;

    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    // A dynamic import is required: index.ts runs main() at module evaluation
    // time, so it must not load until the env vars and spies above are in place.
    // A plain static import would run too early, and vi.resetModules() would
    // only force a costlier re-evaluation, so neither is used here.
    await import("../../src/index.js");
    // main() rejects synchronously here, but the .catch() callback is a microtask.
    await new Promise<void>((resolve) => setImmediate(resolve));

    const output = stderr.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
    expect(output).toContain("reddit-mcp-server failed to start");
    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain(secretTail);
    expect(output).not.toContain(secret);
    expect(stdout).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    // Kept generous as a safety net; the mocks above remove the dominant cost.
  }, 60_000);
});
