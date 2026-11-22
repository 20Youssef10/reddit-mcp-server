/**
 * Server assembly: builds the dependency graph (token manager, limiter,
 * cache, adapter, services) and the McpServer factory used by serveStdio.
 *
 * Deps are injected once at process start and shared across per-connection
 * server instances (the protocol layer is stateless per the 2026-07-28 spec).
 */

import { McpServer, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";
import type { FetchLike } from "./reddit/fetch-like.js";
import { TokenManager, persistRotatedRefreshToken } from "./reddit/auth.js";
import { RateLimiter, TwoTierRateLimiter } from "./reddit/rate-limit.js";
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
import type { Principal } from "./auth/principal.js";
import {
  availabilityForPrincipal,
  describeAvailability,
  registerTools,
  scopesFingerprint,
  selectTools,
  type ToolAvailabilityInput,
} from "./tools/registry.js";
import { registerStatusResource } from "./resources/status.js";
import {
  DEFAULT_TOKEN_MANAGER_CACHE_SIZE,
  PerPrincipalTokenManagerProvider,
} from "./store/per-principal-token-manager.js";
import type { UserTokenStore } from "./store/token-store.js";

export interface ServerDependencies {
  config: AppConfig;
  logger: Logger;
  reddit: RedditApiAdapter;
  tokenManager: TokenManager;
  /** HTTP only. Stdio leaves this undefined (one shared manager, 0600 file). */
  tokenManagerProvider?: PerPrincipalTokenManagerProvider;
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
  /** HTTP test seam: inject the encrypted per-principal store. */
  tokenStore?: UserTokenStore;
  /** HTTP test seam: inject the per-principal token-manager provider. */
  tokenManagerProvider?: PerPrincipalTokenManagerProvider;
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
    // F-02 (stdio path): a rotated refresh token is written straight back to
    // the 0600 auth file before the access token is handed to the caller.
    // HTTP never uses this callback — its managers rotate into the encrypted
    // per-principal store instead (see tokenManagerProvider below).
    // No token value is ever passed to the logger.
    onTokenRotated: async (newRefreshToken) => {
      await persistRotatedRefreshToken(config.authFilePath, newRefreshToken, options.now);
    },
  });

  // Stage 6 HTTP: user-scoped calls are resolved per principal from the
  // ENCRYPTED store at request time (the provider reads the ALS principal).
  // The shared manager above then serves ONLY app-only tokens in HTTP mode.
  // Stdio never constructs a provider, so its single-manager path is unchanged.
  const tokenManagerProvider =
    config.transport === "http"
      ? (options.tokenManagerProvider ??
        new PerPrincipalTokenManagerProvider({
          config,
          fetchImpl,
          now: options.now,
          maxEntries: DEFAULT_TOKEN_MANAGER_CACHE_SIZE,
          ...(options.tokenStore !== undefined ? { store: options.tokenStore } : {}),
        }))
      : undefined;

  // Stdio keeps the exact legacy single bucket. HTTP uses the Stage 6
  // two-tier gate: ONE global client-ID bucket that every call (app-only
  // included) passes through before token selection, plus a per-principal
  // fairness bucket keyed by the server-resolved principal id.
  const limiter =
    config.transport === "http"
      ? new TwoTierRateLimiter({
          globalQpm: config.globalQpm,
          perUserQpm: config.perUserQpm,
          now: options.now,
          sleep: options.sleep,
        })
      : new RateLimiter({ qpm: config.rateLimitQpm, now: options.now, sleep: options.sleep });
  const cache = new ResponseCache(config.cache, options.now ?? Date.now);

  const rest = new RestClient({
    baseUrl: REDDIT_API_BASE_URL,
    tokenManager,
    // HTTP: per-principal user tokens from the encrypted store; stdio: omitted.
    ...(tokenManagerProvider !== undefined
      ? { userTokenProvider: (principal: Principal | undefined) => tokenManagerProvider.get(principal) }
      : {}),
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
  // Multi-process guard: a lock failure is logged loudly and fails open
  // (the in-process mutation mutex still serialises this process).
  const safeguardStorage = createFileSafeguardStorage(config.safeguardFile, (error) =>
    logger.error({ err: error.message }, "safeguard advisory lock unavailable; failing open"),
  );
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

  return { config, logger, reddit, tokenManager, tokenManagerProvider, ctx, availability };
}

/**
 * Create one McpServer instance (the factory serveStdio calls per connection).
 * Serves BOTH protocol eras: 2026-07-28 (via server/discover) and the
 * 2025-era initialize handshake, per the official SDK serving guidance.
 *
 * Stage 6: when `principal` is supplied (HTTP transport), gates/profile still
 * come from configuration but user-auth presence and granted Reddit scopes
 * come from THAT principal's stored record — so tools/list, instructions and
 * the status resource are per-principal, not one boot-time value. The ToolContext
 * carries the resolved principal so handlers and services can attribute state.
 * Stdio calls omit `principal` and remain byte-for-byte unchanged.
 */
export function createMcpServerInstance(deps: ServerDependencies, principal?: Principal): McpServer {
  const availability = availabilityForPrincipal(deps.availability, principal);
  const ctx: ToolContext = principal === undefined ? deps.ctx : { ...deps.ctx, principal };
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
      instructions: describeAvailability(availability),
    },
  );
  const selected = selectTools(availability);
  registerTools(server, selected, ctx, availability);
  // P2-12: secret-free availability resource, same data as the instructions.
  registerStatusResource(server, availability, deps.config.budgets);
  deps.logger.info({ tools: selected.length }, "tool surface registered");
  return server;
}

/** Bounded LRU cache of per-principal McpServer instances. */
export class ServerInstanceCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, McpServer>();

  constructor(maxEntries = 100) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error(`ServerInstanceCache maxEntries must be a positive integer (got ${maxEntries}).`);
    }
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): McpServer | undefined {
    const found = this.entries.get(key);
    if (found !== undefined) {
      // Refresh recency on a hit (Map preserves insertion order).
      this.entries.delete(key);
      this.entries.set(key, found);
    }
    return found;
  }

  set(key: string, server: McpServer): void {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, server);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  /** Evict all instances for one principal (relink / scope change). */
  invalidatePrincipal(principalId: string): number {
    let removed = 0;
    const prefix = `${principalId}:`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Module-level default cache (HTTP); stdio never touches it. */
export const defaultServerInstanceCache = new ServerInstanceCache(100);

/** Cache key: principal id + a hash of its effective granted scopes. */
export function serverInstanceKey(principal: Principal, base: ToolAvailabilityInput): string {
  const effective = availabilityForPrincipal(base, principal);
  return `${principal.id}::${scopesFingerprint(effective.grantedScopes)}`;
}

/**
 * Return the (cached) per-principal McpServer, creating it on a miss. A scope
 * change yields a different fingerprint and therefore a fresh instance with a
 * fresh tools/list; `cache.invalidatePrincipal(id)` forces eviction on relink.
 */
export function getOrCreatePerPrincipalServer(
  deps: ServerDependencies,
  principal: Principal,
  cache: ServerInstanceCache = defaultServerInstanceCache,
): McpServer {
  const key = serverInstanceKey(principal, deps.availability);
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const server = createMcpServerInstance(deps, principal);
  cache.set(key, server);
  return server;
}
