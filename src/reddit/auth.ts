import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RedditError } from "./errors.js";
import type { RedditTokenResponse } from "./types.js";
import type { FetchLike } from "./fetch-like.js";

/**
 * OAuth2 token lifecycle (plan §10.3 reddit/auth.ts):
 * - app-only tokens (client_credentials) for read tools
 * - user tokens (refresh_token grant; legacy password grant as discouraged
 *   script-app fallback) for gated domains
 * - proactive refresh at T-5min, single-flight refresh, 1h expiry
 * - refresh token persisted in a 0600 file written by `reddit-mcp-cli login`
 */

/** Hard-coded per plan §11.1 (anti-spoofing): auth endpoints are not configurable via env. */
export const REDDIT_AUTHORIZE_URL = "https://www.reddit.com/api/v1/authorize";
export const REDDIT_TOKEN_URL = "https://www.reddit.com/api/v1/access_token";
export const REDDIT_API_BASE_URL = "https://oauth.reddit.com";

/** Refresh this long before expiry (access tokens live 1 hour). */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export type AuthMode = "app" | "user";

export interface AuthFileRecord {
  version: 1;
  refreshToken: string;
  username?: string;
  scope?: string;
  createdAt: string;
}

export interface TokenManagerOptions {
  clientId?: string;
  clientSecret?: string;
  userAgent: string;
  /** Refresh token from the environment (takes precedence over the file). */
  refreshToken?: string;
  legacyUsername?: string;
  legacyPassword?: string;
  authFilePath: string;
  fetchImpl: FetchLike;
  /**
   * F-02: called when Reddit rotates a refresh token. The callback is awaited
   * before the fresh access token is returned, so a rotated token cannot be
   * dropped between the token response and the next refresh. Never log it.
   */
  onTokenRotated?: (newRefreshToken: string) => void | Promise<void>;
  /** Test seams. */
  now?: () => number;
  tokenUrl?: string;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

export function expandHome(p: string): string {
  if (p.startsWith("~")) {
    return path.join(os.homedir(), p.slice(1));
  }
  return p;
}

export async function readAuthFile(filePath: string): Promise<AuthFileRecord | undefined> {
  const resolved = expandHome(filePath);
  try {
    const raw = await fs.readFile(resolved, "utf8");
    const parsed = JSON.parse(raw) as AuthFileRecord;
    if (parsed?.version !== 1 || typeof parsed.refreshToken !== "string" || parsed.refreshToken.length === 0) {
      throw new Error("malformed auth file");
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new RedditError({
      code: "CONFIG_MISSING",
      message: `Auth file ${resolved} exists but is malformed. Re-run \`reddit-mcp-cli login\` to rewrite it.`,
    });
  }
}

export async function writeAuthFile(filePath: string, record: AuthFileRecord): Promise<void> {
  const resolved = expandHome(filePath);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  // chmod again in case the file already existed with looser perms.
  await fs.chmod(resolved, 0o600);
}

export async function deleteAuthFile(filePath: string): Promise<void> {
  const resolved = expandHome(filePath);
  await fs.rm(resolved, { force: true });
}

/**
 * F-02: persist a rotated refresh token while preserving the other login
 * metadata. Reuses writeAuthFile so the 0600 mode is always (re)applied.
 * The token is only written to the protected file — never logged.
 */
export async function persistRotatedRefreshToken(
  filePath: string,
  newRefreshToken: string,
  now: () => number = Date.now,
): Promise<void> {
  const existing = await readAuthFile(filePath);
  await writeAuthFile(filePath, {
    version: 1,
    refreshToken: newRefreshToken,
    username: existing?.username,
    scope: existing?.scope,
    createdAt: existing?.createdAt ?? new Date(now()).toISOString(),
  });
}

export class TokenManager {
  private readonly options: TokenManagerOptions;
  private readonly now: () => number;
  private appToken?: CachedToken;
  private userToken?: CachedToken;
  private fileRefreshToken?: string;
  private fileScope?: string;
  private fileUsername?: string;
  private fileLoaded = false;
  private inflightUserRefresh?: Promise<CachedToken>;
  private inflightAppRefresh?: Promise<CachedToken>;

  constructor(options: TokenManagerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  /** The effective refresh token (env wins over auth file). */
  async getRefreshToken(): Promise<string | undefined> {
    if (this.options.refreshToken) return this.options.refreshToken;
    await this.ensureFileLoaded();
    return this.fileRefreshToken;
  }

  /** Scopes recorded at login time (used for gate-based tool filtering). */
  async getGrantedScopes(): Promise<string[] | undefined> {
    if (this.options.refreshToken) return undefined; // env token: scope unknown
    await this.ensureFileLoaded();
    if (!this.fileScope) return undefined;
    return this.fileScope.split(" ").filter((s) => s.length > 0);
  }

  async getUsername(): Promise<string | undefined> {
    if (this.options.legacyUsername) return this.options.legacyUsername;
    await this.ensureFileLoaded();
    return this.fileUsername;
  }

  async hasUserAuth(): Promise<boolean> {
    if (this.options.refreshToken) return true;
    if (this.options.legacyUsername && this.options.legacyPassword) return true;
    await this.ensureFileLoaded();
    return this.fileRefreshToken !== undefined;
  }

  private async ensureFileLoaded(): Promise<void> {
    if (this.fileLoaded) return;
    const record = await readAuthFile(this.options.authFilePath);
    if (record) {
      this.fileRefreshToken = record.refreshToken;
      this.fileScope = record.scope;
      this.fileUsername = record.username;
    }
    this.fileLoaded = true;
  }

  private requireCredentials(): void {
    if (!this.options.clientId || !this.options.clientSecret) {
      throw new RedditError({
        code: "CONFIG_MISSING",
        message:
          "Reddit credentials are not configured. Set REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET in the server environment (see the README setup section), then restart the server.",
      });
    }
  }

  /** App-only token (client_credentials) — public read access. */
  async getAppToken(): Promise<string> {
    this.requireCredentials();
    if (this.appToken && this.appToken.expiresAt - REFRESH_MARGIN_MS > this.now()) {
      return this.appToken.token;
    }
    this.inflightAppRefresh ??= this.requestToken(
      { grant_type: "client_credentials" },
      "app",
    ).finally(() => {
      this.inflightAppRefresh = undefined;
    });
    return (await this.inflightAppRefresh).token;
  }

  /** User token — refresh-token grant (or legacy password grant). */
  async getUserToken(): Promise<string> {
    this.requireCredentials();
    if (!this.hasUserAuthSync()) {
      throw new RedditError({
        code: "AUTH_REQUIRED",
        message:
          "This tool needs an authorised Reddit user. Run `reddit-mcp-cli login` (npm run login) once to store a refresh token, then restart the server.",
      });
    }
    if (this.userToken && this.userToken.expiresAt - REFRESH_MARGIN_MS > this.now()) {
      return this.userToken.token;
    }
    return (await this.refreshUserToken()).token;
  }

  /** Force-refresh (used after a mid-flight 401). Single-flight. */
  async refreshUserToken(): Promise<CachedToken> {
    this.inflightUserRefresh ??= this.fetchUserToken()
      .finally(() => {
        this.inflightUserRefresh = undefined;
      });
    return this.inflightUserRefresh;
  }

  private hasUserAuthSync(): boolean {
    return Boolean(
      this.options.refreshToken ||
        this.options.legacyUsername ||
        this.fileRefreshToken,
    );
  }

  private async fetchUserToken(): Promise<CachedToken> {
    if (this.options.refreshToken || this.fileRefreshToken) {
      const refreshToken = this.options.refreshToken ?? this.fileRefreshToken;
      return this.requestToken({ grant_type: "refresh_token", refresh_token: refreshToken }, "user");
    }
    // Legacy script-app mode (discouraged): password grant.
    return this.requestToken(
      {
        grant_type: "password",
        username: this.options.legacyUsername,
        password: this.options.legacyPassword,
      },
      "user",
    );
  }

  invalidateUserToken(): void {
    this.userToken = undefined;
  }

  invalidateAppToken(): void {
    this.appToken = undefined;
  }

  /** Used by the login CLI: exchange an authorisation code for tokens. */
  async exchangeAuthorizationCode(code: string, redirectUri: string): Promise<{ refreshToken: string; accessToken: string; scope?: string }> {
    this.requireCredentials();
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    });
    const response = await this.tokenRequest(body);
    if (!response.refresh_token) {
      throw new RedditError({
        code: "AUTH_FAILED",
        message:
          "Reddit did not return a refresh token. Ensure the app is a web/installed app and the authorisation URL used duration=permanent.",
      });
    }
    return {
      refreshToken: response.refresh_token,
      accessToken: response.access_token,
      scope: response.scope,
    };
  }

  private async requestToken(
    params: Record<string, string | undefined>,
    mode: AuthMode,
  ): Promise<CachedToken> {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) body.set(key, value);
    }
    const response = await this.tokenRequest(body);
    const cached: CachedToken = {
      token: response.access_token,
      expiresAt: this.now() + response.expires_in * 1000,
    };

    // F-02: Reddit may rotate the refresh token on any refresh grant. Keep the
    // single-flight promise intact and await persistence before returning.
    if (
      mode === "user" &&
      response.refresh_token &&
      response.refresh_token !== this.currentUserRefreshToken()
    ) {
      // Use the rotated token for subsequent refreshes in this process too,
      // regardless of whether the original came from the env or the 0600 file.
      if (this.options.refreshToken) this.options.refreshToken = response.refresh_token;
      else this.fileRefreshToken = response.refresh_token;
      if (this.options.onTokenRotated) await this.options.onTokenRotated(response.refresh_token);
    }

    if (mode === "app") this.appToken = cached;
    else this.userToken = cached;
    return cached;
  }

  private currentUserRefreshToken(): string | undefined {
    return this.options.refreshToken ?? this.fileRefreshToken;
  }

  private async tokenRequest(body: URLSearchParams): Promise<RedditTokenResponse> {
    const credentials = Buffer.from(`${this.options.clientId}:${this.options.clientSecret}`, "utf8").toString("base64");
    let response: Response;
    try {
      response = await this.options.fetchImpl(this.options.tokenUrl ?? REDDIT_TOKEN_URL, {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": this.options.userAgent,
        },
        body: body.toString(),
      });
    } catch {
      throw new RedditError({
        code: "UNAVAILABLE",
        message: "Could not reach Reddit's token endpoint (network failure).",
      });
    }
    if (response.status === 401 || response.status === 403) {
      const hint =
        response.status === 403
          ? " If the app was recently denied or is not registered under Reddit's Responsible Builder Policy, access may have been revoked."
          : "";
      throw new RedditError({
        code: "AUTH_FAILED",
        message: `Reddit rejected the OAuth credentials (HTTP ${response.status}). Verify REDDIT_CLIENT_ID/REDDIT_CLIENT_SECRET.${hint}`,
        status: response.status,
      });
    }
    if (response.status === 400) {
      const payload = (await response.json().catch(() => undefined)) as RedditTokenResponse | undefined;
      if (payload?.error === "invalid_grant") {
        throw new RedditError({
          code: "AUTH_FAILED",
          message:
            "The stored refresh token was rejected (expired or revoked). Re-run `reddit-mcp-cli login` and restart the server.",
        });
      }
      throw new RedditError({
        code: "AUTH_FAILED",
        message: `Reddit rejected the token request (HTTP 400, error=${payload?.error ?? "unknown"}).`,
        status: 400,
      });
    }
    if (!response.ok) {
      throw new RedditError({
        code: "UNAVAILABLE",
        message: `Reddit's token endpoint returned HTTP ${response.status}.`,
        status: response.status,
      });
    }
    const payload = (await response.json().catch(() => {
      throw new RedditError({
        code: "UNAVAILABLE",
        message: "Reddit's token endpoint returned a non-JSON response.",
      });
    })) as RedditTokenResponse;
    if (!payload.access_token) {
      throw new RedditError({
        code: "AUTH_FAILED",
        message: `Reddit's token endpoint returned no access token (error=${payload.error ?? "unknown"}).`,
      });
    }
    return payload;
  }
}
