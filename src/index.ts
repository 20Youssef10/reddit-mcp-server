#!/usr/bin/env node

/**
 * stdio entrypoint (plan §10.4). Serves both protocol eras via the official
 * serveStdio helper: a 2026-07-28 modern opening (server/discover) pins the
 * modern era; a 2025-era `initialize` handshake is served for older clients.
 *
 * Stage 6: `MCP_TRANSPORT=http` boots the stateless Streamable HTTP listener
 * after full config validation. The stdio path below is byte-for-byte
 * unchanged.
 */

import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig, describeConfig } from "./config/index.js";
import { createLogger, redactSecrets } from "./logger.js";
import { buildDependencies, createMcpServerInstance } from "./server.js";
import { startHttpServer } from "./http.js";

async function main(): Promise<void> {
  // HTTP opts into full validation; stdio keeps the lenient pre-Stage-6 parse.
  const httpRequested = (process.env.MCP_TRANSPORT?.trim() || "stdio") === "http";
  const config = loadConfig(process.env, httpRequested ? { requireHttpConfig: true } : undefined);
  const logger = createLogger(config.logLevel);

  if (config.transport === "http") {
    logger.info({ boot: describeConfig(config) }, "starting reddit-mcp-server (http)");
    const handle = await startHttpServer(config, logger, buildDependencies, {
      // Binding a non-loopback interface is only permitted when the operator
      // actually configured MCP_HTTP_HOST. TLS stays at the reverse proxy.
      allowNonLoopbackBind: process.env.MCP_HTTP_HOST !== undefined,
    });
    const shutdown = (signal: string) => {
      logger.info({ signal }, "shutting down");
      void handle.close().finally(() => process.exit(0));
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    return;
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
  // Startup failures go to stderr (stdout is protocol-owned). A ConfigError
  // can echo an operator-supplied value (e.g. an invalid enum), so run the
  // final message through the same redactor as every structured log line.
  // Literal env secrets are passed too, so even non-pattern-shaped values are
  // censored. Nothing here writes to stdout and the exit code stays 1.
  const message = `reddit-mcp-server failed to start: ${error instanceof Error ? error.message : String(error)}`;
  const literalSecrets = [
    process.env.REDDIT_CLIENT_SECRET,
    process.env.REDDIT_REFRESH_TOKEN,
    process.env.REDDIT_PASSWORD,
    process.env.MCP_TOKEN_KEY,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  // eslint-disable-next-line no-console
  console.error(redactSecrets(message, literalSecrets));
  process.exit(1);
});
