/**
 * Error taxonomy: Reddit response -> typed error -> MCP result (plan §10.6).
 *
 * Every message is guaranteed secret-free: Reddit error bodies are never
 * echoed verbatim (they may contain request fragments); only classified,
 * curated text is surfaced to the client or logs.
 */

export type RedditErrorCode =
  | "CONFIG_MISSING"
  | "AUTH_REQUIRED"
  | "AUTH_FAILED"
  | "GATE_DISABLED"
  | "SCOPE_MISSING"
  | "ACCESS_DENIED"
  | "NOT_FOUND"
  | "VALIDATION"
  | "RATE_LIMITED"
  | "UNAVAILABLE"
  | "PROTOCOL"
  | "INTERNAL";

/**
 * Machine-readable, secret-free error envelope attached to tool results as
 * `_meta["reddit.error"]` (H5). The human-readable `content` text is kept
 * unchanged; this view is additive and never contains Reddit bodies, tokens
 * or stack traces.
 */
export interface RedditErrorMetadata {
  code: RedditErrorCode;
  scope?: string;
  gate?: string;
  requiredScopes?: readonly string[];
  retryAfterMs?: number;
  hint?: string;
}

export interface RedditErrorOptions {
  code: RedditErrorCode;
  message: string;
  /** HTTP status from Reddit, when applicable. */
  status?: number;
  /** The missing OAuth scope, for SCOPE_MISSING. */
  scope?: string;
  /** Gate that must be enabled, for SCOPE_MISSING / AUTH_REQUIRED guidance. */
  gate?: string;
  /** All OAuth scopes the tool needs, for SCOPE_MISSING guidance. */
  requiredScopes?: readonly string[];
  /** Suggested retry delay in milliseconds, for RATE_LIMITED / UNAVAILABLE. */
  retryAfterMs?: number;
  /** Reddit RtJson field errors, for VALIDATION. */
  fieldErrors?: string[];
  /** Curated, actionable next step (never a raw error body). */
  hint?: string;
}

export class RedditError extends Error {
  readonly code: RedditErrorCode;
  readonly status?: number;
  readonly scope?: string;
  readonly gate?: string;
  readonly requiredScopes?: readonly string[];
  readonly retryAfterMs?: number;
  readonly fieldErrors?: string[];
  readonly hint?: string;

  constructor(options: RedditErrorOptions) {
    super(options.message);
    this.name = "RedditError";
    this.code = options.code;
    this.status = options.status;
    this.scope = options.scope;
    this.gate = options.gate;
    this.requiredScopes = options.requiredScopes;
    this.retryAfterMs = options.retryAfterMs;
    this.fieldErrors = options.fieldErrors;
    this.hint = options.hint;
  }

  /** Stable taxonomy code for the machine-readable error envelope. */
  toErrorCode(): RedditErrorCode {
    return this.code;
  }

  /** Secret-free machine-readable view for `_meta["reddit.error"]`. */
  toMetadata(): RedditErrorMetadata {
    const metadata: RedditErrorMetadata = { code: this.code };
    if (this.scope !== undefined) metadata.scope = this.scope;
    if (this.gate !== undefined) metadata.gate = this.gate;
    if (this.requiredScopes !== undefined) metadata.requiredScopes = [...this.requiredScopes];
    if (this.retryAfterMs !== undefined) metadata.retryAfterMs = this.retryAfterMs;
    if (this.hint !== undefined) metadata.hint = this.hint;
    return metadata;
  }

  /** Stable, secret-free, human-readable rendering for tool results. */
  toUserMessage(): string {
    const parts = [`${this.code}: ${this.message}`];
    if (this.scope) {
      parts.push(
        `Required OAuth scope: ${this.scope}.` +
          (this.gate ? ` Enable the ${this.gate} gate and re-login with the expanded scope set.` : ""),
      );
    }
    if (this.retryAfterMs !== undefined && this.retryAfterMs > 0) {
      parts.push(`Retry after ~${Math.ceil(this.retryAfterMs / 1000)}s.`);
    }
    // F-05: fieldErrors are deliberately NOT rendered here. Reddit builds them
    // from response bodies and can echo attacker-submitted text, which would
    // inject untrusted content into the error channel. They stay available to
    // server-side logs/tests via the `fieldErrors` property only; `_meta` never
    // carries them either (see toMetadata()).
    return parts.join(" ");
  }
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Map an HTTP status + parsed body to the taxonomy. */
export function errorFromStatus(
  status: number,
  context: {
    method: string;
    path: string;
    scope?: string;
    gate?: string;
    requiredScopes?: readonly string[];
  },
  retryAfterMs?: number,
): RedditError {
  switch (status) {
    case 401:
      return new RedditError({
        code: "AUTH_FAILED",
        message:
          "Reddit rejected the credentials (HTTP 401). Verify REDDIT_CLIENT_ID/REDDIT_CLIENT_SECRET and the stored refresh token.",
        status,
      });
    case 403: {
      // 403 is ambiguous between insufficient scope and private/quarantined
      // content. The plan's taxonomy maps it to SCOPE_MISSING when a scope is
      // implicated and ACCESS_DENIED otherwise.
      if (context.scope) {
        return new RedditError({
          code: "SCOPE_MISSING",
          message: `Reddit denied ${context.method} ${context.path}: the authorisation lacks a required scope.`,
          status,
          scope: context.scope,
          gate: context.gate,
          requiredScopes: context.requiredScopes,
        });
      }
      return new RedditError({
        code: "ACCESS_DENIED",
        message:
          `Reddit denied access (HTTP 403) to ${context.path}. ` +
          "The content may be private, quarantined, or gated; or the app may not have access under Reddit's current developer policies. " +
          "If your Reddit app is not registered under the Responsible Builder Policy process, API access is being removed starting 2027-01-12.",
        status,
      });
    }
    case 404:
      return new RedditError({
        code: "NOT_FOUND",
        message: `Not found (HTTP 404) at ${context.path}. The post, subreddit, or user may be deleted, removed, or misspelled.`,
        status,
      });
    case 400:
    case 409:
    case 422:
      return new RedditError({
        code: "VALIDATION",
        message: `Reddit rejected the request (HTTP ${status}) for ${context.path}.`,
        status,
      });
    case 429:
      return new RedditError({
        code: "RATE_LIMITED",
        message:
          "Reddit rate limit exhausted (HTTP 429) after retries. The server throttles to its configured QPM budget; wait before retrying.",
        status,
        retryAfterMs,
      });
    default:
      if (status >= 500) {
        return new RedditError({
          code: "UNAVAILABLE",
          message: `Reddit server error (HTTP ${status}) after retries. Reddit may be having an incident; retry shortly.`,
          status,
          retryAfterMs: retryAfterMs ?? 5_000,
        });
      }
      return new RedditError({
        code: "PROTOCOL",
        message: `Unexpected HTTP ${status} from Reddit for ${context.path}.`,
        status,
      });
  }
}

export function networkError(context: { method: string; path: string }, cause: unknown): RedditError {
  const isTimeout = cause instanceof Error && cause.name === "AbortError";
  return new RedditError({
    code: "UNAVAILABLE",
    message: isTimeout
      ? `Reddit request timed out after retries (${context.method} ${context.path}).`
      : `Network failure reaching Reddit (${context.method} ${context.path}). Check connectivity.`,
  });
}

/** Guard: never let a raw body (possibly HTML error page) leak into results. */
export function parseError(context: { path: string }): RedditError {
  return new RedditError({
    code: "UNAVAILABLE",
    message:
      `Reddit returned a non-JSON response for ${context.path} (likely an outage or block page). ` +
      "The raw body was discarded; retry later.",
  });
}
