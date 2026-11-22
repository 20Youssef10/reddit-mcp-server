import { z } from "zod";

/**
 * Configuration for reddit-mcp-server (Appendix C of docs/research-and-plan.md).
 *
 * Load order and defaults follow the plan's configuration reference exactly.
 * Missing credentials do NOT fail startup (AC-2): the server starts and every
 * credential-dependent tool call returns a clear configuration error instead.
 */

export const APP_NAME = "reddit-mcp-server" as const;
export const APP_VERSION = "1.0.0" as const;

export const ToolProfileSchema = z.enum(["minimal", "standard", "full"]);
export type ToolProfile = z.infer<typeof ToolProfileSchema>;

export const NsfwPolicySchema = z.enum(["ask", "never", "always"]);
export type NsfwPolicy = z.infer<typeof NsfwPolicySchema>;

/**
 * Stage 6 token-store surface. `keychain` is declared now but intentionally
 * deferred: only `file` is implemented by this phase of the server.
 */
export const TokenStoreSchema = z.enum(["file", "keychain"]);
export type TokenStore = z.infer<typeof TokenStoreSchema>;

export interface FeatureGates {
  /** Write domain (submit/edit/delete/report). Default OFF. */
  write: boolean;
  /** Interaction domain (vote/save/subscribe). Default OFF. */
  interactions: boolean;
  /** Private messages (reddit_send_message), independent of write. Default OFF. */
  messages: boolean;
  /** Moderation domain. Default OFF. */
  mod: boolean;
}

export interface SafeguardSettings {
  postsPerHour: number;
  commentsPerHour: number;
  messagesPerHour: number;
  /** Minimum spacing between content-creating mutations. */
  minIntervalMs: number;
}

export interface BudgetSettings {
  listingDefaultLimit: number;
  listingMaxLimit: number;
  commentDefaultLimit: number;
  commentMaxLimit: number;
  commentDefaultDepth: number;
  commentMaxDepth: number;
  /** Hard cap for any single text body returned to the client. */
  bodyMaxChars: number;
  /** Soft cap for a tool's structured output (bytes). */
  structuredMaxBytes: number;
}

export interface CacheSettings {
  maxEntries: number;
  ttlMs: {
    listing: number;
    postDetail: number;
    subredditInfo: number;
    rules: number;
    user: number;
  };
}

export interface AppConfig {
  /** Reddit application credentials. May be absent (read tools then fail with CONFIG_MISSING). */
  clientId?: string;
  clientSecret?: string;
  userAgent: string;
  redirectUri: string;
  /** Refresh token from the environment (alternative to the 0600 token file). */
  refreshToken?: string;
  /** Legacy script-app credentials — discouraged, never logged. */
  legacyUsername?: string;
  legacyPassword?: string;
  transport: "stdio" | "http";
  httpPort: number;
  /** HTTP bind host (loopback by default). Ignored by the stdio transport. */
  httpHost: string;
  /** Absolute public URL advertised by the HTTP transport. HTTP-only. */
  publicUrl?: string;
  /** OIDC issuer for bearer-token verification. HTTP-only. */
  oauthIssuer?: string;
  /** Expected audience for bearer-token verification. HTTP-only. */
  oauthAudience?: string;
  /** Optional JWKS URL pin; when absent the issuer's discovery document is used. */
  oauthJwksUrl?: string;
  /** Directory holding per-principal token records (HTTP-only). */
  tokenStoreDir: string;
  /** Raw signing key. SECRET — never included in describeConfig or logs. */
  tokenKey?: string;
  /** Path to a file containing the signing key. Never logged. */
  tokenKeyFile?: string;
  /** Public key identifier (kid). Safe to log. */
  tokenKeyId?: string;
  /** Declared enum; `keychain` is deferred and not yet implemented. */
  tokenStore: TokenStore;
  /** Aggregate per-client rate budget for the HTTP transport (hard cap 100). */
  globalQpm: number;
  /** Internal: `MCP_GLOBAL_QPM` was explicitly set in the HTTP environment. */
  globalQpmExplicit?: boolean;
  /** Per-principal rate budget for the HTTP transport. */
  perUserQpm: number;
  /** Internal: `MCP_PER_USER_QPM` was explicitly set in the HTTP environment. */
  perUserQpmExplicit?: boolean;
  allowedOrigins: string[];
  allowedHosts: string[];
  trustProxy: boolean;
  /** Allows http:// public URLs for loopback hosts during local development. */
  devInsecureHttp: boolean;
  rateLimitQpm: number;
  requestTimeoutMs: number;
  gates: FeatureGates;
  toolProfile: ToolProfile;
  nsfwPolicy: NsfwPolicy;
  safeguards: SafeguardSettings;
  budgets: BudgetSettings;
  cache: CacheSettings;
  logLevel: string;
  authFilePath: string;
  auditLogPath: string;
  /** Durable write-safeguard state (0600 JSON). */
  safeguardFile: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const DEFAULT_AUTH_FILE = "~/.config/reddit-mcp-server/auth.json";
const DEFAULT_AUDIT_LOG = "~/.config/reddit-mcp-server/audit.jsonl";
const DEFAULT_SAFEGUARD_FILE = "~/.config/reddit-mcp-server/safeguards.json";
const DEFAULT_TOKEN_STORE_DIR = "~/.config/reddit-mcp-server/tokens";
const DEFAULT_HTTP_HOST = "127.0.0.1";
const DEFAULT_GLOBAL_QPM = 80;
const DEFAULT_PER_USER_QPM = 25;

function parseBoolean(value: string | undefined, name: string): boolean {
  if (value === undefined || value === "") return false;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
    throw new ConfigError(
      `Invalid boolean for ${name}: ${JSON.stringify(value)} — use "true" or "false".`,
    );
}

function parseInt32(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || Number.isNaN(n)) {
    throw new ConfigError(`Invalid integer for ${name}: ${JSON.stringify(value)}.`);
  }
  return n;
}

/** New HTTP-only knobs are ignored (never fatal) while running stdio. */
function parseIntHttp(value: string | undefined, name: string, fallback: number, strict: boolean): number {
  if (!strict) {
    if (value === undefined || value === "") return fallback;
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) && !Number.isNaN(n) ? n : fallback;
  }
  return parseInt32(value, name, fallback);
}

function parseBooleanHttp(value: string | undefined, name: string, strict: boolean): boolean {
  if (!strict) {
    try {
      return parseBoolean(value, name);
    } catch {
      return false;
    }
  }
  return parseBoolean(value, name);
}

function parseList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function isAbsoluteHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/** https:// anywhere; http:// only for loopback hosts in dev mode. */
function isAllowedHttpUrl(config: AppConfig, value: string): boolean {
  if (!isAbsoluteHttpUrl(value)) return false;
  const parsed = new URL(value);
  if (parsed.protocol === "https:") return true;
  return config.devInsecureHttp && isLoopbackHost(parsed.hostname);
}

function defaultUserAgent(username?: string): string {
  const account = username && username.length > 0 ? username : "unspecified";
  return `node:reddit-mcp-server:${APP_VERSION} (by /u/${account})`;
}

export interface LoadConfigOptions {
  /** Overrides for the auth/audit file paths (used by tests to isolate the filesystem). */
  authFilePath?: string;
  auditLogPath?: string;
  /**
   * Stage 6: run `validateHttpConfig` before returning. HTTP wiring opts in
   * when it lands; stdio never sets this, so its boot path is unchanged.
   */
  requireHttpConfig?: boolean;
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  options: LoadConfigOptions = {},
): AppConfig {
  const errors: string[] = [];

  const clientId = env.REDDIT_CLIENT_ID?.trim() || undefined;
  const clientSecret = env.REDDIT_CLIENT_SECRET?.trim() || undefined;
  if (env.REDDIT_CLIENT_ID !== undefined && env.REDDIT_CLIENT_ID.trim() === "") {
    errors.push("REDDIT_CLIENT_ID is set but empty.");
  }
  if (env.REDDIT_CLIENT_SECRET !== undefined && env.REDDIT_CLIENT_SECRET.trim() === "") {
    errors.push("REDDIT_CLIENT_SECRET is set but empty.");
  }

  const legacyUsername = env.REDDIT_USERNAME?.trim() || undefined;
  const legacyPassword = env.REDDIT_PASSWORD?.trim() || undefined;

  const userAgent = env.REDDIT_USER_AGENT?.trim() || defaultUserAgent(legacyUsername);
  const redirectUri = env.REDDIT_REDIRECT_URI?.trim() || "http://localhost:8888/callback";

  // Kept for the HTTP cross-check below: a default (implicit) budget is not
  // an operator decision, so an implicitly low global cap must not invalidate
  // an explicitly raised per-user budget.
  const globalQpmRaw = env.MCP_GLOBAL_QPM?.trim();
  const perUserQpmRaw = env.MCP_PER_USER_QPM?.trim();

  const transport = (env.MCP_TRANSPORT?.trim() || "stdio") as AppConfig["transport"];
  if (transport !== "stdio" && transport !== "http") {
    errors.push(`MCP_TRANSPORT must be "stdio" or "http" (got ${JSON.stringify(transport)}).`);
  }
  // All newly introduced HTTP-only knobs are parsed leniently in stdio mode:
  // stdio ignores them entirely and must boot exactly as before Stage 6.
  const strictHttp = transport === "http";

  const tokenStoreRaw = env.REDDIT_TOKEN_STORE?.trim() || "file";
  const tokenStoreParsed = TokenStoreSchema.safeParse(tokenStoreRaw);
  if (!tokenStoreParsed.success) {
    errors.push(`REDDIT_TOKEN_STORE must be file|keychain (got ${JSON.stringify(tokenStoreRaw)}).`);
  }

  const rateLimitQpm = parseInt32(env.REDDIT_RATE_LIMIT_QPM, "REDDIT_RATE_LIMIT_QPM", 60);
  if (rateLimitQpm < 1 || rateLimitQpm > 100) {
    errors.push(
      `REDDIT_RATE_LIMIT_QPM must be between 1 and 100 (Reddit free-tier ceiling is 100 QPM per OAuth client ID); got ${rateLimitQpm}.`,
    );
  }

  const toolProfileRaw = env.REDDIT_TOOL_PROFILE?.trim() || "full";
  const toolProfileParsed = ToolProfileSchema.safeParse(toolProfileRaw);
  if (!toolProfileParsed.success) {
    errors.push(`REDDIT_TOOL_PROFILE must be minimal|standard|full (got ${JSON.stringify(toolProfileRaw)}).`);
  }

  const nsfwRaw = env.REDDIT_NSFW_POLICY?.trim() || "ask";
  const nsfwParsed = NsfwPolicySchema.safeParse(nsfwRaw);
  if (!nsfwParsed.success) {
    errors.push(`REDDIT_NSFW_POLICY must be ask|never|always (got ${JSON.stringify(nsfwRaw)}).`);
  }

  const safeguards: SafeguardSettings = {
    postsPerHour: clampPositive(
      parseInt32(env.REDDIT_WRITE_POSTS_PER_HOUR, "REDDIT_WRITE_POSTS_PER_HOUR", 5), 1, 1000),
    commentsPerHour: clampPositive(
      parseInt32(env.REDDIT_WRITE_COMMENTS_PER_HOUR, "REDDIT_WRITE_COMMENTS_PER_HOUR", 30), 1, 1000),
    messagesPerHour: clampPositive(
      parseInt32(env.REDDIT_MESSAGES_PER_HOUR, "REDDIT_MESSAGES_PER_HOUR", 10), 1, 1000),
    minIntervalMs: clampPositive(
      parseInt32(env.REDDIT_WRITE_MIN_INTERVAL_MS, "REDDIT_WRITE_MIN_INTERVAL_MS", 15_000), 0, 3_600_000),
  };

  if (errors.length > 0) {
    throw new ConfigError(`Invalid configuration:\n  - ${errors.join("\n  - ")}`);
  }

  const config: AppConfig = {
    clientId,
    clientSecret,
    userAgent,
    redirectUri,
    refreshToken: env.REDDIT_REFRESH_TOKEN?.trim() || undefined,
    legacyUsername,
    legacyPassword,
    transport: transport === "http" && env.MCP_TRANSPORT ? "http" : "stdio",
    httpPort: parseInt32(env.MCP_HTTP_PORT, "MCP_HTTP_PORT", 3000),
    httpHost: env.MCP_HTTP_HOST?.trim() || DEFAULT_HTTP_HOST,
    publicUrl: env.MCP_PUBLIC_URL?.trim() || undefined,
    oauthIssuer: env.MCP_OAUTH_ISSUER?.trim() || undefined,
    oauthAudience: env.MCP_OAUTH_AUDIENCE?.trim() || undefined,
    oauthJwksUrl: env.MCP_OAUTH_JWKS_URL?.trim() || undefined,
    tokenStoreDir: env.MCP_TOKEN_STORE_DIR?.trim() || DEFAULT_TOKEN_STORE_DIR,
    tokenKey: env.MCP_TOKEN_KEY?.trim() || undefined,
    tokenKeyFile: env.MCP_TOKEN_KEY_FILE?.trim() || undefined,
    tokenKeyId: env.MCP_TOKEN_KEY_ID?.trim() || undefined,
    tokenStore: tokenStoreParsed.success ? tokenStoreParsed.data : "file",
    globalQpm: parseIntHttp(globalQpmRaw, "MCP_GLOBAL_QPM", DEFAULT_GLOBAL_QPM, strictHttp),
    globalQpmExplicit: strictHttp && Boolean(globalQpmRaw),
    perUserQpm: parseIntHttp(perUserQpmRaw, "MCP_PER_USER_QPM", DEFAULT_PER_USER_QPM, strictHttp),
    perUserQpmExplicit: strictHttp && Boolean(perUserQpmRaw),
    allowedOrigins: parseList(env.MCP_ALLOWED_ORIGINS),
    allowedHosts: parseList(env.MCP_ALLOWED_HOSTS),
    trustProxy: parseBooleanHttp(env.MCP_TRUST_PROXY, "MCP_TRUST_PROXY", strictHttp),
    devInsecureHttp: parseBooleanHttp(env.MCP_DEV_INSECURE_HTTP, "MCP_DEV_INSECURE_HTTP", strictHttp),
    rateLimitQpm,
    requestTimeoutMs: 10_000,
    gates: {
      write: parseBoolean(env.REDDIT_ENABLE_WRITE, "REDDIT_ENABLE_WRITE"),
      interactions: parseBoolean(env.REDDIT_ENABLE_INTERACTIONS, "REDDIT_ENABLE_INTERACTIONS"),
      messages: parseBoolean(env.REDDIT_ENABLE_MESSAGES, "REDDIT_ENABLE_MESSAGES"),
      mod: parseBoolean(env.REDDIT_ENABLE_MOD, "REDDIT_ENABLE_MOD"),
    },
    toolProfile: toolProfileParsed.success ? toolProfileParsed.data : "full",
    nsfwPolicy: nsfwParsed.success ? nsfwParsed.data : "ask",
    safeguards,
    budgets: {
      listingDefaultLimit: 25,
      listingMaxLimit: 100,
      commentDefaultLimit: 100,
      commentMaxLimit: 100,
      commentDefaultDepth: 6,
      commentMaxDepth: 10,
      bodyMaxChars: 500,
      structuredMaxBytes: 32_768,
    },
    cache: {
      maxEntries: 200,
      ttlMs: {
        listing: 30_000,
        postDetail: 10_000,
        subredditInfo: 300_000,
        rules: 3_600_000,
        user: 60_000,
      },
    },
    logLevel: env.LOG_LEVEL?.trim() || "info",
    authFilePath: options.authFilePath ?? env.REDDIT_AUTH_FILE?.trim() ?? DEFAULT_AUTH_FILE,
    auditLogPath: options.auditLogPath ?? env.REDDIT_AUDIT_LOG?.trim() ?? DEFAULT_AUDIT_LOG,
    safeguardFile: env.REDDIT_SAFEGUARD_FILE?.trim() || DEFAULT_SAFEGUARD_FILE,
  };

  if (options.requireHttpConfig) validateHttpConfig(config);
  return config;
}

/**
 * Stage 6 HTTP-mode validation. The HTTP transport is not wired yet, so this
 * is validation only: callers opt in (via `loadConfig(..., { requireHttpConfig:
 * true })` or directly) when the transport lands. stdio never calls it.
 *
 * All problems are aggregated into ONE actionable ConfigError so an operator
 * fixes the whole HTTP surface in a single pass.
 */
export function validateHttpConfig(config: AppConfig): void {
  const problems: string[] = [];

  if (!config.publicUrl) {
    problems.push("MCP_PUBLIC_URL is required for MCP_TRANSPORT=http (absolute https:// URL).");
  } else if (!isAllowedHttpUrl(config, config.publicUrl)) {
    problems.push(
      "MCP_PUBLIC_URL must be an absolute https:// URL (http:// is only allowed for loopback hosts with MCP_DEV_INSECURE_HTTP=true).",
    );
  }

  if (!config.oauthIssuer) {
    problems.push("MCP_OAUTH_ISSUER is required for MCP_TRANSPORT=http.");
  } else if (!isAllowedHttpUrl(config, config.oauthIssuer)) {
    problems.push("MCP_OAUTH_ISSUER must be an absolute https:// URL.");
  }

  if (!config.oauthAudience) {
    problems.push("MCP_OAUTH_AUDIENCE is required for MCP_TRANSPORT=http.");
  }

  if (config.oauthJwksUrl && !isAllowedHttpUrl(config, config.oauthJwksUrl)) {
    problems.push("MCP_OAUTH_JWKS_URL, when set, must be an absolute https:// URL.");
  }

  if (!config.tokenKey && !config.tokenKeyFile) {
    problems.push("A token key is required: set MCP_TOKEN_KEY or MCP_TOKEN_KEY_FILE.");
  }

  if (config.globalQpm < 1 || config.globalQpm > 100) {
    problems.push(
      `MCP_GLOBAL_QPM must be between 1 and 100 (Reddit free-tier ceiling); got ${config.globalQpm}.`,
    );
  }
  if (config.perUserQpm < 1 || config.perUserQpm > 100) {
    problems.push(`MCP_PER_USER_QPM must be between 1 and 100; got ${config.perUserQpm}.`);
  }
  // Both budgets were explicitly configured: the fairness bucket can never be
  // allowed to exceed the hard per-client cap. Defaults are excluded so an
  // implicit global cap cannot invalidate an operator-chosen per-user value.
  if (
    config.globalQpmExplicit === true &&
    config.perUserQpmExplicit === true &&
    config.perUserQpm > config.globalQpm
  ) {
    problems.push(
      `MCP_PER_USER_QPM (${config.perUserQpm}) must not exceed MCP_GLOBAL_QPM (${config.globalQpm}); ` +
        "lower the per-user budget or raise the global budget.",
    );
  }
  if (config.httpPort < 1 || config.httpPort > 65_535) {
    problems.push(`MCP_HTTP_PORT must be between 1 and 65535; got ${config.httpPort}.`);
  }

  if (problems.length > 0) {
    throw new ConfigError(
      `Invalid HTTP transport configuration (MCP_TRANSPORT=http). Fix all of the following, then restart:\n  - ${problems.join("\n  - ")}`,
    );
  }
}

function clampPositive(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * OAuth scopes requested by `login`, computed from the enabled gates
 * (Appendix B: least privilege — disabling a gate removes its scopes).
 *
 * Base user-mode scopes cover the 14 default read tools (identity, read,
 * history for own content, mysubreddits for subscriptions, privatemessages
 * for the inbox). `messages` adds no extra scope: privatemessages is already
 * in the base set because the inbox read tool needs it; the gate controls
 * only whether reddit_send_message is exposed.
 */
export function computeScopesForGates(gates: FeatureGates): string[] {
  const scopes = new Set<string>([
    "identity",
    "read",
    "history",
    "mysubreddits",
    "privatemessages",
  ]);
  if (gates.write) {
    scopes.add("submit");
    scopes.add("edit");
    scopes.add("report");
  }
  if (gates.interactions) {
    scopes.add("vote");
    scopes.add("save");
    scopes.add("subscribe");
  }
  if (gates.mod) {
    scopes.add("modposts");
    scopes.add("modlog");
    scopes.add("modcontributors");
    scopes.add("modmail");
    scopes.add("modself");
    // Appendix A marks modconfig "verify" for reddit_mod_set_post_moderation
    // (nsfw/spoiler states). Requested alongside the mod gate so those state
    // changes work; flagged for the Stage 1 scope probe.
    scopes.add("modconfig");
  }
  return [...scopes].sort();
}

/** Human-readable summary used by `doctor` and startup logs. */
export function describeConfig(config: AppConfig): string {
  const gateNames: string[] = [];
  if (config.gates.write) gateNames.push("write");
  if (config.gates.interactions) gateNames.push("interactions");
  if (config.gates.messages) gateNames.push("messages");
  if (config.gates.mod) gateNames.push("mod");
  const lines = [
    `profile=${config.toolProfile} nsfw=${config.nsfwPolicy} rateLimit=${config.rateLimitQpm}qpm`,
    `gates=${gateNames.length === 0 ? "none (read-only)" : gateNames.join("+")}`,
  ];

  // Stdio with default env must produce the exact pre-Stage-6 string. Only
  // surface the HTTP block when HTTP mode or an HTTP-only knob is in play.
  const hasHttpSurface =
    config.transport === "http" ||
    Boolean(
      config.publicUrl ||
        config.oauthIssuer ||
        config.oauthAudience ||
        config.oauthJwksUrl ||
        config.tokenKey ||
        config.tokenKeyFile ||
        config.tokenKeyId ||
        config.allowedOrigins.length ||
        config.allowedHosts.length ||
        config.trustProxy ||
        config.devInsecureHttp,
    ) ||
    config.globalQpm !== DEFAULT_GLOBAL_QPM ||
    config.perUserQpm !== DEFAULT_PER_USER_QPM ||
    config.tokenStoreDir !== DEFAULT_TOKEN_STORE_DIR ||
    config.tokenStore !== "file";
  if (!hasHttpSurface) return lines.join(" ");

  // Only public values. Never emit tokenKey, tokenKeyFile contents, client
  // secrets, refresh tokens, or the principal-hash salt.
  lines.push(
    `transport=${config.transport} http=${config.httpHost}:${config.httpPort} publicUrl=${config.publicUrl ?? "unset"}`,
    `oauth=issuer:${config.oauthIssuer ?? "unset"} audience:${config.oauthAudience ?? "unset"} jwks:${config.oauthJwksUrl ?? "discovery"}`,
    `limits=global:${config.globalQpm}qpm perUser:${config.perUserQpm}qpm`,
    `tokenStore=${config.tokenStore} dir=${config.tokenStoreDir} keyId=${config.tokenKeyId ?? "unset"} keyConfigured=${Boolean(config.tokenKey || config.tokenKeyFile)}`,
    `allow=origins:${config.allowedOrigins.length} hosts:${config.allowedHosts.length} trustProxy:${config.trustProxy}`,
  );
  return lines.join(" ");
}
