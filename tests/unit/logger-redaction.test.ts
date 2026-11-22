/**
 * Stage 6 S8 — secret redaction across every log surface.
 *
 * Two layers are exercised:
 *  - pino structured `redact` (REDACTION_PATHS, root + nested fields);
 *  - `redactSecrets()` on the serialized line, which covers free-form
 *    `msg`/`err.message` strings and plain-console-style text.
 *
 * Every assertion greps the captured stderr stream for ZERO hits of a known
 * secret value — it never only checks that a particular field was censored.
 */

import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  REDACTION_PATHS,
  SECRET_KEYS,
  createLogger,
  redactSecrets,
} from "../../src/logger.js";
import { auditAttribution } from "../../src/services/audit.js";
import { principalHash, principalId } from "../../src/auth/principal.js";
import { encrypt, type MasterKey } from "../../src/store/keyring.js";
import { invalidTokenError } from "../../src/auth/verify.js";

function capture(secrets: readonly string[] = []) {
  let output = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString("utf8");
      callback();
    },
  });
  const logger = createLogger("info", stream, { secrets });
  return {
    logger,
    read: async (): Promise<string> => {
      // pino writes to a custom Writable asynchronously; one macrotask is
      // enough for the buffered line to reach the sink.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      return output;
    },
  };
}

describe("REDACTION_PATHS", () => {
  it("covers every secret surface at root, depth 1 and depth 2", async () => {
    const cap = capture();
    const root: Record<string, unknown> = {};
    const depth1: Record<string, unknown> = {};
    const depth2: Record<string, unknown> = {};
    for (const key of SECRET_KEYS) {
      root[key] = `ROOT_SECRET_FOR_${key}`;
      depth1[key] = `D1_SECRET_FOR_${key}`;
      depth2[key] = `D2_SECRET_FOR_${key}`;
    }
    const expected = [
      ...SECRET_KEYS.map((key) => `ROOT_SECRET_FOR_${key}`),
      ...SECRET_KEYS.map((key) => `D1_SECRET_FOR_${key}`),
      ...SECRET_KEYS.map((key) => `D2_SECRET_FOR_${key}`),
    ];
    expect(REDACTION_PATHS).toContain("accessToken");
    expect(REDACTION_PATHS).toContain("refreshToken");
    expect(REDACTION_PATHS).toContain("clientSecret");
    expect(REDACTION_PATHS).toContain("authorization");
    expect(REDACTION_PATHS).toContain("*.token");
    expect(REDACTION_PATHS).toContain("*.ciphertext");
    expect(REDACTION_PATHS).toContain("*.nonce");
    expect(REDACTION_PATHS).toContain("*.state");
    expect(REDACTION_PATHS).toContain("code");
    expect(REDACTION_PATHS).toContain("code_verifier");
    expect(REDACTION_PATHS).toContain("jwt");
    expect(REDACTION_PATHS).toContain("assertion");
    expect(REDACTION_PATHS).toContain("MCP_TOKEN_KEY");
    expect(REDACTION_PATHS).toContain("MCP_TOKEN_KEY_FILE");
    expect(REDACTION_PATHS).toContain("MCP_PRINCIPAL_SALT");
    expect(REDACTION_PATHS.some((path) => path.startsWith("MCP_OAUTH_"))).toBe(true);
    expect(REDACTION_PATHS).toContain("principal");

    cap.logger.info({ ...root, nested: depth1, deeper: { inner: depth2 } }, "redaction probe");
    const out = await cap.read();
    for (const secret of expected) expect(out).not.toContain(secret);
    expect(out).toContain("[REDACTED]");
  });
});

describe("free-form string scrubbing", () => {
  it("removes JWTs, Bearer values, key=value assignments and registered literals", async () => {
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.SFNBTlRPT1JFVkFMVUU";
    const bearer = "sk-live-abcdefghijklmnopqrstuvwxyz";
    const literal = "literal-secret-9f8e7d6c";
    const cap = capture([literal]);
    cap.logger.error(
      { err: `HTTP failure: Authorization: Bearer ${bearer}; jwt=${jwt}` },
      `onboarding failed code=${literal}`,
    );
    const out = await cap.read();
    for (const secret of [jwt, bearer, literal]) expect(out).not.toContain(secret);
    expect(out).toContain("[REDACTED]");
  });

  it("scrubs plain-console-style text (startup errors, token-store warnings)", () => {
    const secret = "plains-text-secret-0123456789";
    const startup = `reddit-mcp-server failed to start: MCP_OAUTH_CLIENT_SECRET=${secret}`;
    const warning = `[warn] Reddit token revocation failed; refresh_token=${secret}`;
    const future = "MCP_OAUTH_FUTURE_KNOB=another-secret-value-abc";
    for (const text of [startup, warning, future]) {
      const safe = redactSecrets(text, [secret]);
      expect(safe).not.toContain(secret);
      expect(safe).not.toContain("another-secret-value-abc");
      expect(safe).toContain("[REDACTED]");
    }
  });

  it("is idempotent and safe on empty/non-secret text", () => {
    expect(redactSecrets("")).toBe("");
    expect(redactSecrets('{"level":30,"msg":"all good"}')).toBe('{"level":30,"msg":"all good"}');
    const once = redactSecrets('{"accessToken":"s3cr3t"}');
    expect(once).toBe(redactSecrets(once));
    expect(once).not.toContain("s3cr3t");
  });
});

describe("representative Stage 6 log paths", () => {
  it("HTTP error logs never expose the rejected credential", async () => {
    const token = "http-error-bearer-token-AAAABBBB";
    const cap = capture([token]);
    cap.logger.error(
      { err: `http request failed: Authorization: Bearer ${token}`, method: "POST", path: "/mcp" },
      "http request failed",
    );
    expect(await cap.read()).not.toContain(token);
  });

  it("JWT verification failures never expose the token material", async () => {
    const token = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJhdHRhY2tlciJ9.SVNHTkFUVVJFX1NFQ1JFVA";
    const cap = capture([token]);
    const error = invalidTokenError();
    cap.logger.error(
      { err: `${error.message}; Authorization: Bearer ${token}; jwt=${token}` },
      "bearer verification failed",
    );
    const out = await cap.read();
    expect(out).not.toContain(token);
    expect(out).not.toContain("SVNHTkFUVVJFX1NFQ1JFVA");
  });

  it("onboarding error logs never expose state, code or code_verifier", async () => {
    const state = "onboarding-state-SECRETSTATE";
    const code = "onboarding-code-SECRETCODE";
    const verifier = "onboarding-verifier-SECRETVERIFIER";
    const cap = capture([state, code, verifier]);
    cap.logger.error(
      {
        err: "Reddit rejected the authorization code.",
        state,
        code,
        code_verifier: verifier,
      },
      "onboarding callback failed",
    );
    const out = await cap.read();
    for (const secret of [state, code, verifier]) expect(out).not.toContain(secret);
  });

  it("token-store error logs never expose ciphertext, nonce, refresh or key material", async () => {
    const refresh = "refresh-token-SECRETREFRESH";
    const key = "MCP_TOKEN_KEY=base64-key-SECRETKEYVALUE";
    const master: MasterKey = { kid: "kid-test", key: Buffer.alloc(32, 7) };
    const envelope = encrypt(refresh, "issuer|subject", master);
    const cap = capture([refresh, key]);
    cap.logger.error(
      { err: `AUTH_REQUIRED ${key}`, record: envelope, refreshToken: refresh },
      "token store record could not be read",
    );
    const out = await cap.read();
    for (const secret of [refresh, key, envelope.ciphertext, envelope.nonce]) {
      expect(out).not.toContain(secret);
    }
  });

  it("audit failure logs never expose the raw principal id", async () => {
    const principal = principalId("https://issuer.example", "alice@example.com");
    const cap = capture([principal]);
    const attribution = auditAttribution({ id: principal, issuer: "https://issuer.example", subject: "alice@example.com" });
    expect(attribution.principal).toBe(principalHash(principal));
    cap.logger.error({ tool: "reddit_get_me", ...attribution, principal }, "audit write failed");
    cap.logger.info({ principal }, "raw principal must be censored");
    const out = await cap.read();
    expect(out).not.toContain("alice@example.com");
    expect(out).not.toContain(principal);
  });
});
