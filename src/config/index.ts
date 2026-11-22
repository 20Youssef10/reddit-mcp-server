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

function defaultUserAgent(username?: string): string {
  const account = username && username.length > 0 ? username : "unspecified";
  return `node:reddit-mcp-server:${APP_VERSION} (by /u/${account})`;
}

export interface LoadConfigOptions {
  /** Overrides for the auth/audit file paths (used by tests to isolate the filesystem). */
  authFilePath?: string;
  auditLogPath?: string;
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

  const transport = (env.MCP_TRANSPORT?.trim() || "stdio") as AppConfig["transport"];
  if (transport !== "stdio" && transport !== "http") {
    errors.push(`MCP_TRANSPORT must be "stdio" or "http" (got ${JSON.stringify(transport)}).`);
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

  return {
    clientId,
    clientSecret,
    userAgent,
    redirectUri,
    refreshToken: env.REDDIT_REFRESH_TOKEN?.trim() || undefined,
    legacyUsername,
    legacyPassword,
    transport: transport === "http" && env.MCP_TRANSPORT ? "http" : "stdio",
    httpPort: parseInt32(env.MCP_HTTP_PORT, "MCP_HTTP_PORT", 3000),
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
  return [
    `profile=${config.toolProfile} nsfw=${config.nsfwPolicy} rateLimit=${config.rateLimitQpm}qpm`,
    `gates=${gateNames.length === 0 ? "none (read-only)" : gateNames.join("+")}`,
  ].join(" ");
}
