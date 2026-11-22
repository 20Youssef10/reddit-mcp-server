/**
 * Reddit REST client plumbing shared by the adapter:
 * - Bearer auth (app or user token) with transparent 401 refresh-and-retry
 * - rate-limiter integration (bucket + X-Ratelimit feedback)
 * - jittered backoff retries for 429/5xx/network (max 3 attempts)
 * - 10s request timeout via AbortController
 * - JSON-only parsing with HTML/outage-page guard (bodies never leak)
 * - TTL cache for GETs (per content class, auth-mode-scoped keys)
 */

import type { Logger } from "pino";
import { RedditError, errorFromStatus, networkError, parseError } from "./errors.js";
import type { TokenManager } from "./auth.js";
import { backoffDelayMs, type RateLimitGate } from "./rate-limit.js";
import type { Principal } from "../auth/principal.js";
import type { RtJson } from "./types.js";
import type { FetchLike } from "./fetch-like.js";
import { appCacheKey, userCacheKey, type ResponseCache } from "../services/cache.js";
import { getPrincipal } from "../util/request-context.js";

export type AuthKind = "app" | "user";
export type CacheClass = "listing" | "postDetail" | "subredditInfo" | "rules" | "user" | "none";

/**
 * Stage 6 HTTP seam. When supplied, USER-auth calls resolve their TokenManager
 * from the current request's verified principal instead of the shared
 * env/auth-file manager. App-only calls keep using `tokenManager` (shared).
 * Stdio omits this function entirely and stays byte-for-byte unchanged.
 */
export type UserTokenProvider = (principal: Principal | undefined) => Promise<TokenManager>;

export interface RestClientOptions {
  baseUrl: string;
  tokenManager: TokenManager;
  /** HTTP only — per-principal user-token selection (see above). */
  userTokenProvider?: UserTokenProvider;
  limiter: RateLimitGate;
  cache: ResponseCache;
  fetchImpl: FetchLike;
  userAgent: string;
  timeoutMs: number;
  logger?: Logger;
  /** Test seam for deterministic backoff. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface RequestInput {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  form?: Record<string, string | number | boolean | undefined>;
  auth: AuthKind;
  cacheClass: CacheClass;
  /** Scope implicated when a 403 arrives (for SCOPE_MISSING mapping). */
  scopeOnDeny?: string;
  /** Gate the calling tool belongs to (actionable guidance on SCOPE_MISSING). */
  gate?: string;
  /** All scopes the calling tool requires (carried into the error context). */
  requiredScopes?: readonly string[];
}

const MAX_ATTEMPTS = 3;

export class RestClient {
  private readonly options: RestClientOptions;

  constructor(options: RestClientOptions) {
    this.options = options;
  }

  async getJson<T>(input: Omit<RequestInput, "method" | "form">): Promise<T> {
    return this.request<T>({ ...input, method: "GET" });
  }

  async postForm<T>(input: Omit<RequestInput, "method" | "query">): Promise<T> {
    return this.request<T>({ ...input, method: "POST" });
  }

  private buildUrl(input: RequestInput): string {
    const url = new URL(`${this.options.baseUrl}${input.path}`);
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  private cacheKey(input: RequestInput, url: string, principalId?: string): string {
    // App/public entries stay in the shared `app:` namespace; user data is
    // namespaced by principal so two users can never share an entry even with
    // colliding URLs. Stdio (no principal) keeps the legacy `user:` prefix.
    return input.auth === "app"
      ? appCacheKey(input.auth, url)
      : userCacheKey(principalId, input.auth, url);
  }

  private async request<T>(input: RequestInput): Promise<T> {
    const url = this.buildUrl(input);
    const { logger } = this.options;
    // Identity comes ONLY from the server-established request context, never
    // from tool arguments. Stdio has no principal -> global-only rate path.
    const principal = getPrincipal();
    const principalId = principal?.id;

    // Stage 6: resolve the token source once per call. In HTTP mode a user-auth
    // call NEVER reads the shared env/auth-file manager — the provider either
    // returns THIS principal's manager or fails closed with AUTH_REQUIRED.
    // App-only (client_credentials) stays global. The resolved manager is kept
    // for the 401 retry so the transparent refresh uses the same identity.
    const tokenManager =
      input.auth === "user" && this.options.userTokenProvider !== undefined
        ? await this.options.userTokenProvider(principal)
        : this.options.tokenManager;

    if (input.method === "GET" && input.cacheClass !== "none") {
      const cached = this.options.cache.get(input.cacheClass, this.cacheKey(input, url, principalId));
      if (cached !== undefined) {
        logger?.debug({ path: input.path }, "reddit cache hit");
        return cached as T;
      }
    }

    let attempt = 0;
    let refreshedAfter401 = false;
    for (;;) {
      await this.options.limiter.acquire(principalId);
      const token =
        input.auth === "app"
          ? await tokenManager.getAppToken()
          : await tokenManager.getUserToken();

      let response: Response;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
        try {
          const init: RequestInit = {
            method: input.method,
            headers: {
              Authorization: `Bearer ${token}`,
              "User-Agent": this.options.userAgent,
            },
            signal: controller.signal,
          };
          if (input.method === "POST") {
            init.headers = {
              ...init.headers,
              "Content-Type": "application/x-www-form-urlencoded",
            };
            init.body = new URLSearchParams(
              Object.entries(input.form ?? {}).map(
                ([k, v]) => [k, String(v)] as [string, string],
              ),
            ).toString();
          }
          response = await this.options.fetchImpl(url, init);
        } finally {
          clearTimeout(timer);
        }
      } catch (cause) {
        this.options.limiter.recordFailure();
        if (attempt + 1 < MAX_ATTEMPTS) {
          const delay = backoffDelayMs(attempt);
          logger?.warn({ path: input.path, attempt, delay }, "reddit network failure; retrying");
          await (this.options.sleep ?? defaultSleep)(delay);
          attempt += 1;
          continue;
        }
        throw networkError({ method: input.method, path: input.path }, cause);
      }

      this.options.limiter.recordRateLimitFeedback(
        {
          used: parseNumberHeader(response.headers, "x-ratelimit-used"),
          remaining: parseNumberHeader(response.headers, "x-ratelimit-remaining"),
          reset: parseNumberHeader(response.headers, "x-ratelimit-reset"),
        },
        principalId,
      );

      if (response.status === 401 && !refreshedAfter401) {
        // Token expired mid-flight: refresh once, retry (plan §10.6 — transparent).
        refreshedAfter401 = true;
        if (input.auth === "app") tokenManager.invalidateAppToken();
        else tokenManager.invalidateUserToken();
        continue;
      }

      if (response.status === 429 || response.status >= 500) {
        this.options.limiter.recordFailure();
        const retryAfterMs = parseNumberHeader(response.headers, "retry-after") !== null
          ? Number(response.headers.get("retry-after")) * 1000
          : undefined;
        if (response.status === 429) {
          this.options.limiter.report429(
            retryAfterMs !== undefined ? retryAfterMs / 1000 : undefined,
            principalId,
          );
        }
        if (attempt + 1 < MAX_ATTEMPTS) {
          const delay = backoffDelayMs(attempt, retryAfterMs);
          logger?.warn({ path: input.path, status: response.status, attempt, delay }, "reddit retryable status; backing off");
          await (this.options.sleep ?? defaultSleep)(delay);
          attempt += 1;
          continue;
        }
        throw errorFromStatus(
          response.status,
          {
            method: input.method,
            path: input.path,
            scope: input.scopeOnDeny,
            gate: input.gate,
            requiredScopes: input.requiredScopes,
          },
          retryAfterMs,
        );
      }

      if (!response.ok) {
        // Non-retryable error status: classify without leaking the body.
        if (response.status === 403 && input.scopeOnDeny) {
          throw errorFromStatus(403, {
            method: input.method,
            path: input.path,
            scope: input.scopeOnDeny,
            gate: input.gate,
            requiredScopes: input.requiredScopes,
          });
        }
        throw errorFromStatus(response.status, { method: input.method, path: input.path });
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw parseError({ path: input.path });
      }
      this.options.limiter.recordSuccess();
      logger?.debug({ path: input.path, status: response.status }, "reddit request ok");

      if (input.method === "GET" && input.cacheClass !== "none") {
        this.options.cache.set(input.cacheClass, this.cacheKey(input, url, principalId), payload);
      }
      return payload as T;
    }
  }
}

function parseNumberHeader(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (raw === null) return null;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : null;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * RtJson helper: Reddit returns HTTP 200 with an `errors` array for logical
 * failures on most POST endpoints — surface them as VALIDATION errors.
 */
export function assertRtJsonOk(payload: RtJson, context: { path: string }): Record<string, unknown> {
  const errors = payload?.json?.errors ?? [];
  if (errors.length > 0) {
    const fieldErrors = errors.map(([field, message]) => `${field || "general"}: ${message}`);
    throw new RedditError({
      code: "VALIDATION",
      message: `Reddit rejected the request (${context.path}).`,
      fieldErrors,
    });
  }
  return payload?.json?.data ?? {};
}
