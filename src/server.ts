/**
 * Server assembly: builds the dependency graph (token manager, limiter,
 * cache, adapter, services) and the McpServer factory used by serveStdio.
 *
 * Deps are injected once at process start and shared across per-connection
 * server instances (the protocol layer is stateless per the 2026-07-28 spec).
 */

import { McpServer, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";
import type { FetchLike } from "./reddit/fetch-like.js";
import { TokenManager } from "./reddit/auth.js";
import { RateLimiter } from "./reddit/rate-limit.js";
import { RestClient } from "./reddit/rest-client.js";
import { RedditApiAdapter } from "./reddit/adapter.js";
import { REDDIT_API_BASE_URL } from "./reddit/auth.js";
import { ResponseCache } from "./services/cache.js";
import { NsfwPolicyService } from "./services/nsfw.js";
import { SafeguardService, createFileSafeguardStorage } from "./services/safeguards.js";
import { AuditLogger } from "./services/audit.js";
import type { AppConfig } from "./config/index.js";
import { APP_NAME, APP_VERSION } from "./config/index.js";
import type { Logger } from "./logger.js";
import type { ToolContext } from "./tools/define.js";
import {
  describeAvailability,
  registerTools,
  selectTools,
  type ToolAvailabilityInput,
} from "./tools/registry.js";
import { registerStatusResource } from "./resources/status.js";

export interface ServerDependencies {
  config: AppConfig;
  logger: Logger;
  reddit: RedditApiAdapter;
  tokenManager: TokenManager;
  ctx: ToolContext;
  availability: ToolAvailabilityInput;
}

export interface BuildServerOptions {
  config: AppConfig;
  logger: Logger;
  /** Test seam: inject a deterministic fetch implementation. */
  fetchImpl?: FetchLike;
  /** Test seams. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export async function buildDependencies(options: BuildServerOptions): Promise<ServerDependencies> {
  const { config, logger } = options;
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));

  const tokenManager = new TokenManager({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    userAgent: config.userAgent,
    refreshToken: config.refreshToken,
    legacyUsername: config.legacyUsername,
    legacyPassword: config.legacyPassword,
    authFilePath: config.authFilePath,
    fetchImpl,
    now: options.now,
  });

  const limiter = new RateLimiter({ qpm: config.rateLimitQpm, now: options.now, sleep: options.sleep });
  const cache = new ResponseCache(config.cache, options.now ?? Date.now);

  const rest = new RestClient({
    baseUrl: REDDIT_API_BASE_URL,
    tokenManager,
    limiter,
    cache,
    fetchImpl,
    userAgent: config.userAgent,
    timeoutMs: config.requestTimeoutMs,
    logger,
    sleep: options.sleep,
    now: options.now,
  });

  // F-04: scope/gate context is request-scoped via AsyncLocalStorage in the
  // registry; the adapter has no shared mutable scope object. Its constructor
  // default is only a fallback for direct calls outside a dispatched tool.
  const reddit = new RedditApiAdapter(rest);
  const nsfw = new NsfwPolicyService(config.nsfwPolicy);
  const safeguardStorage = createFileSafeguardStorage(config.safeguardFile);
  const safeguards = new SafeguardService(
    config.safeguards,
    options.now ?? Date.now,
    safeguardStorage,
    (error) => logger.error({ err: error.message }, "safeguard persistence failure; continuing fail-open"),
  );
  if (safeguards.persistenceDegraded) {
    // Startup warning: durable history unavailable, caps restart empty (D2).
    logger.warn("safeguard history could not be loaded; continuing with an empty in-memory window");
  }
  const anyMutationGate = config.gates.write || config.gates.interactions || config.gates.messages || config.gates.mod;
  const audit = new AuditLogger(config.auditLogPath, anyMutationGate);

  const userAuthAvailable = await tokenManager.hasUserAuth();
  const username = await tokenManager.getUsername().catch(() => undefined);
  const grantedScopes = await tokenManager.getGrantedScopes();

  const ctx: ToolContext = {
    reddit,
    config,
    nsfw,
    safeguards,
    audit,
    cache,
    logger,
    username,
  };

  const availability: ToolAvailabilityInput = {
    profile: config.toolProfile,
    gates: config.gates,
    userAuthAvailable,
    grantedScopes,
  };

  logger.info(
    {
      profile: config.toolProfile,
      gates: config.gates,
      nsfw: config.nsfwPolicy,
      qpm: config.rateLimitQpm,
      userAuth: userAuthAvailable,
      grantedScopes: grantedScopes?.length ?? "unknown",
    },
    "reddit-mcp-server dependencies ready",
  );

  return { config, logger, reddit, tokenManager, ctx, availability };
}

/**
 * Create one McpServer instance (the factory serveStdio calls per connection).
 * Serves BOTH protocol eras: 2026-07-28 (via server/discover) and the
 * 2025-era initialize handshake, per the official SDK serving guidance.
 */
export function createMcpServerInstance(deps: ServerDependencies): McpServer {
  const server = new McpServer(
    { name: APP_NAME, version: APP_VERSION },
    {
      supportedProtocolVersions: ["2026-07-28", ...SUPPORTED_PROTOCOL_VERSIONS],
      // SEP-2549: ttlMs/cacheScope on cacheable results (verified on the wire
      // for the modern era; private scope — the tool surface is per-user).
      cacheHints: {
        "tools/list": { ttlMs: 30_000, cacheScope: "private" },
        "server/discover": { ttlMs: 30_000, cacheScope: "private" },
      },
      // H7: instructions reflect the live tool surface (profile, gates, auth,
      // scope-info-known) and tell clients how to expose more tools. No raw
      // granted scope values are ever included.
      instructions: describeAvailability(deps.availability),
    },
  );
  const selected = selectTools(deps.availability);
  registerTools(server, selected, deps.ctx, deps.availability);
  // P2-12: secret-free availability resource, same data as the instructions.
  registerStatusResource(server, deps.availability, deps.config.budgets);
  deps.logger.info({ tools: selected.length }, "tool surface registered");
  return server;
}
