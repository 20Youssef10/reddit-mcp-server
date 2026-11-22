/**
 * Logging (plan NFR-04): pino structured logs to STDERR ONLY.
 * stdout belongs to the MCP stdio transport — nothing may ever write to it
 * from the server (enforced by the no-console ESLint rule).
 *
 * Redaction is always on: credentials, tokens and passwords are censored in
 * every log path. Two independent layers are used because pino's structured
 * `redact` alone does not cover free-form message strings:
 *
 *  1. `REDACTION_PATHS` — pino/fast-redact paths for root and nested fields.
 *  2. `redactSecrets()` — a final, pattern-based scrub of the SERIALIZED line.
 *     This is what catches secrets embedded in `msg`/`err.message` strings and
 *     in plain `console.error`-style text produced by callers that do not use
 *     structured fields. Operators with a plain-console call site should route
 *     its text through `redactSecrets()` before writing it.
 */

import pino from "pino";
import { Writable } from "node:stream";
import { APP_NAME, APP_VERSION } from "./config/index.js";

/**
 * Keys that may carry secret or identifying material.
 *
 * `principal` is listed deliberately: logs must use `principalLogFields()`
 * (`idHash` + `issuer`); a raw principal id (which may be an email/PII) must
 * never appear in a log record. `MCP_OAUTH_*` is spelled out because
 * fast-redact does NOT support prefix wildcards such as `MCP_OAUTH_*` inside a
 * path segment — the pattern-based scrubber in `redactSecrets()` covers any
 * future `MCP_OAUTH_<NEW>` name not enumerated here.
 */
export const SECRET_KEYS = [
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "clientSecret",
  "client_secret",
  "authorization",
  "Authorization",
  "token",
  "ciphertext",
  "nonce",
  "state",
  "code",
  "codeVerifier",
  "code_verifier",
  "jwt",
  "assertion",
  "password",
  "secret",
  "principal",
  "principalId",
  "principal_id",
  "MCP_TOKEN_KEY",
  "MCP_TOKEN_KEY_FILE",
  "MCP_PRINCIPAL_SALT",
  "MCP_OAUTH_ISSUER",
  "MCP_OAUTH_AUDIENCE",
  "MCP_OAUTH_JWKS_URL",
  "MCP_OAUTH_CLIENT_SECRET",
] as const;

/**
 * pino `redact.paths`. Plain keys match only at the root, `*.key` at depth 1
 * and `*.*.key` at depth 2; all three forms are generated for every key.
 * Deeper/nested free-text forms are handled by `redactSecrets()`.
 */
export const REDACTION_PATHS: string[] = [
  ...SECRET_KEYS,
  ...SECRET_KEYS.flatMap((key) => [`*.${key}`, `*.*.${key}`]),
];

const CENSOR = "[REDACTED]";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const KEY_ALTERNATION = SECRET_KEYS.map(escapeRegExp).join("|");

// JSON form: "accessToken": "SOME_VALUE" (or an already-censored value).
const JSON_SECRET_ASSIGNMENT = new RegExp(
  `("(?:${KEY_ALTERNATION})"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`,
  "gi",
);
// Free-text form: accessToken=SOME_VALUE / token: SOME_VALUE.
const BARE_SECRET_ASSIGNMENT = new RegExp(
  `\\b(${KEY_ALTERNATION})(\\s*[:=]\\s*)([^\\s,;&"'}\\]\\]]+)`,
  "gi",
);
// Authorization: Bearer <token> and standalone JWT triplets.
const BEARER_VALUE = /(\bBearer\s+)[A-Za-z0-9._~+/-]+=*/gi;
const JWT_VALUE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
// Any MCP_OAUTH_* key not enumerated in SECRET_KEYS (e.g. a future knob).
const MCP_OAUTH_ASSIGNMENT = /("?MCP_OAUTH_[A-Z0-9_]+"?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|[^\s,;&"'}\]]+)/gi;

/**
 * Scrub already-serialized log text. Safe to call on any string (including
 * plain-console output); idempotent because re-scrubbing `[REDACTED]` is a
 * no-op. `extraSecrets` are literal values that must never survive anywhere in
 * the output — useful as a test seam and for externally supplied secret material.
 */
export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  if (typeof text !== "string" || text.length === 0) return text;
  let out = text;

  // Literal values first (longest first so overlapping values are fully removed).
  const literals = extraSecrets
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .slice()
    .sort((a, b) => b.length - a.length);
  for (const secret of literals) out = out.split(secret).join(CENSOR);

  out = out.replace(JWT_VALUE, CENSOR);
  out = out.replace(BEARER_VALUE, `$1${CENSOR}`);
  out = out.replace(JSON_SECRET_ASSIGNMENT, `$1"${CENSOR}"`);
  out = out.replace(BARE_SECRET_ASSIGNMENT, `$1$2${CENSOR}`);
  out = out.replace(MCP_OAUTH_ASSIGNMENT, `$1"${CENSOR}"`);
  return out;
}

/** Sink that applies `redactSecrets()` to the final serialized log line. */
class RedactingDestination extends Writable {
  constructor(
    private readonly inner: NodeJS.WritableStream,
    private readonly secrets: readonly string[],
  ) {
    super();
  }

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    try {
      this.inner.write(redactSecrets(text, this.secrets));
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Lets pino's `logger.flush()` work with the wrapped destination. */
  flushSync(): void {
    const flush = (this.inner as { flushSync?: () => void }).flushSync;
    if (typeof flush === "function") flush.call(this.inner);
  }
}

export interface LoggerOptions {
  /**
   * Literal secret values that must not appear anywhere in the output.
   * Primarily a test seam; production never knows raw secret values here.
   */
  secrets?: readonly string[];
}

export function createLogger(
  level: string,
  destination: NodeJS.WritableStream = process.stderr,
  options: LoggerOptions = {},
) {
  const sink = new RedactingDestination(destination, options.secrets ?? []);
  return pino(
    {
      name: APP_NAME,
      level,
      base: { version: APP_VERSION },
      redact: { paths: REDACTION_PATHS, censor: CENSOR },
    },
    sink,
  );
}

export type Logger = ReturnType<typeof createLogger>;
