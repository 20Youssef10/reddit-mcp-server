#!/usr/bin/env node

/**
 * stdio entrypoint (plan §10.4). Serves both protocol eras via the official
 * serveStdio helper: a 2026-07-28 modern opening (server/discover) pins the
 * modern era; a 2025-era `initialize` handshake is served for older clients.
 */

import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig, describeConfig } from "./config/index.js";
import { createLogger } from "./logger.js";
import { buildDependencies, createMcpServerInstance } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger(config.logLevel);

  if (config.transport === "http") {
    // Stage 6 (remote Streamable HTTP) is intentionally not part of v1.0
    // (plan §14 defers it); fail fast with migration guidance.
    logger.error(
      "MCP_TRANSPORT=http is not implemented in v1.0.0 (Stage 6 of the roadmap). Run with stdio (default) — see docs/architecture.md.",
    );
    process.exit(1);
  }

  logger.info({ boot: describeConfig(config) }, "starting reddit-mcp-server (stdio)");

  const deps = await buildDependencies({ config, logger });
  const handle = serveStdio(() => createMcpServerInstance(deps), {
    legacy: "serve",
    onerror: (error) => {
      logger.error({ err: error instanceof Error ? error.message : String(error) }, "transport error");
    },
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, "shutting down");
    void handle.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  // Startup failures go to stderr (stdout is protocol-owned).
  // eslint-disable-next-line no-console
  console.error(
    `reddit-mcp-server failed to start: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
