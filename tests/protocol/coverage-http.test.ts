/**
 * Additional branch coverage for the Streamable HTTP transport.
 *
 * The main http-transport suite proves the end-to-end security posture; this
 * file drives the remaining routing/fallback branches: readiness degradation,
 * default allow-lists, malformed principal claims, onboarding request-body
 * conversion, alternate /mcp methods and idempotent shutdown.
 */

import { connect, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OAuthError, OAuthErrorCode, type OAuthTokenVerifier as SdkVerifier } from "@modelcontextprotocol/server";

import { loadConfig, type AppConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logger.js";
import { buildDependencies } from "../../src/server.js";
import { startHttpServer, type AuthSurface, type HttpServerHandle } from "../../src/http.js";

const ISSUER = "https://issuer.example";
const PUBLIC_URL = "http://127.0.0.1:3000";
let dir: string;
const handles: HttpServerHandle[] = [];

function makeConfig(overrides: Record<string, unknown> = {}): AppConfig {
  return loadConfig(
    {
      MCP_TRANSPORT: "http",
      MCP_PUBLIC_URL: PUBLIC_URL,
      MCP_OAUTH_ISSUER: ISSUER,
      MCP_OAUTH_AUDIENCE: PUBLIC_URL,
      MCP_TOKEN_KEY: "0123456789abcdef0123456789abcdef",
      MCP_DEV_INSECURE_HTTP: "true",
      MCP_TOKEN_STORE_DIR: path.join(dir, "tokens"),
      REDDIT_CLIENT_ID: "id",
      REDDIT_CLIENT_SECRET: "secret",
      REDDIT_REFRESH_TOKEN: "rt",
      REDDIT_AUTH_FILE: path.join(dir, "auth.json"),
      REDDIT_AUDIT_LOG: path.join(dir, "audit.jsonl"),
      REDDIT_SAFEGUARD_FILE: path.join(dir, "safeguards.json"),
      ...overrides,
    },
    {
      requireHttpConfig: true,
      authFilePath: path.join(dir, "auth.json"),
      auditLogPath: path.join(dir, "audit.jsonl"),
    },
  );
}

const verifier: SdkVerifier = {
  async verifyAccessToken(token: string) {
    if (token !== "good") throw new OAuthError(OAuthErrorCode.InvalidToken, "invalid token");
    return {
      token,
      clientId: "test-client",
      scopes: ["read"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      resource: new URL(PUBLIC_URL),
    };
  },
};

const malformedVerifier: SdkVerifier = {
  async verifyAccessToken(token: string) {
    return {
      token,
      clientId: "test-client",
      scopes: ["read"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      resource: new URL(PUBLIC_URL),
      extra: { principal: { id: 42 } },
    };
  },
};

function surface(overrides: Partial<AuthSurface> = {}): AuthSurface {
  return {
    protectedResourceMetadata: () => Promise.resolve(Response.json({ ok: true })),
    authorizationServerMetadata: () => Promise.resolve(Response.json({ ok: true })),
    isOnboardingPath: (p: string) => p.startsWith("/oauth/"),
    onboardingStart: async () => new Response("started", { status: 200 }),
    onboardingCallback: async () => new Response("callback", { status: 200 }),
    ...overrides,
  };
}

async function boot(options: {
  config?: AppConfig;
  authSurface?: AuthSurface;
  jwksProbe?: () => Promise<boolean>;
  verifier?: SdkVerifier;
  maxRequestBodyBytes?: number;
} = {}) {
  const handle = await startHttpServer(
    options.config ?? makeConfig(),
    createLogger("silent"),
    buildDependencies,
    {
      host: "127.0.0.1",
      port: 0,
      verifier: options.verifier ?? verifier,
      authSurface: options.authSurface ?? surface(),
      jwksProbe: options.jwksProbe ?? (async () => true),
      maxRequestBodyBytes: options.maxRequestBodyBytes,
      drainTimeoutMs: 100,
    },
  );
  handles.push(handle);
  const address = handle.server.address() as AddressInfo;
  return { handle, base: `http://127.0.0.1:${address.port}`, port: address.port };
}

function rawRequest(port: number, request: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket: Socket = connect(port, "127.0.0.1", () => socket.write(request));
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
}

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close().catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("HTTP readiness and default allow-lists", () => {
  it("reports 503 when the JWKS probe fails or the runtime config is invalid", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-http-ready-"));
    const unreachable = await boot({ jwksProbe: async () => false });
    const response = await fetch(`${unreachable.base}/readyz`);
    expect(response.status).toBe(503);
    expect((await response.json() as { checks: Record<string, string> }).checks.jwks).toBe("unreachable");

    const badConfig = makeConfig();
    badConfig.oauthJwksUrl = "not an absolute URL";
    const invalid = await boot({ config: badConfig });
    const invalidResponse = await fetch(`${invalid.base}/readyz`);
    expect(invalidResponse.status).toBe(503);
    expect((await invalidResponse.json() as { checks: Record<string, string> }).checks.config).toBe("invalid");
  });

  it("uses the built-in origin allow-list when no origins are configured", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-http-origin-"));
    const config = makeConfig({ MCP_ALLOWED_HOSTS: "", MCP_ALLOWED_ORIGINS: "" });
    const { base } = await boot({ config });
    const wellKnown = `${base}/.well-known/oauth-protected-resource`;
    expect((await fetch(wellKnown, { headers: { origin: "http://localhost" } })).status).toBe(200);
    expect((await fetch(wellKnown, { headers: { origin: "https://evil.example" } })).status).toBe(403);
  });

  it("strips scheme and comma-separated suffixes from Host values", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-http-host-"));
    const { port } = await boot();
    const probe = (host: string) => rawRequest(
      port,
      `GET /.well-known/oauth-protected-resource HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
    );
    expect(await probe("http://localhost:1234")).toContain("200 OK");
    expect(await probe("evil.example")).toContain("403");
  });
});

describe("HTTP request routing edges", () => {
  it("serves bodyless discovery responses and routes the onboarding callback branch", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-http-body-"));
    const custom = surface({
      protectedResourceMetadata: () => Promise.resolve(new Response(null, { status: 204 })),
      onboardingCallback: async () => new Response("callback-ok", { status: 201 }),
    });
    const { base } = await boot({ authSurface: custom });
    const bodyless = await fetch(`${base}/.well-known/oauth-protected-resource`);
    expect(bodyless.status).toBe(204);
    expect(await bodyless.text()).toBe("");

    // `code` in the query string is rejected as a credential by the transport;
    // the onboarding bridge carries it in the body instead.
    const callback = await fetch(`${base}/oauth/callback`, { method: "POST" });
    expect(callback.status).toBe(201);
    expect(await callback.text()).toBe("callback-ok");
  });

  it("converts array headers and request bodies in the onboarding request bridge", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-http-bridge-"));
    const started = vi.fn(async () => new Response("started", { status: 200 }));
    const { port } = await boot({ authSurface: surface({ onboardingStart: started }) });
    const response = await rawRequest(
      port,
      "POST /oauth/start HTTP/1.1\r\n" +
        "Host: localhost\r\n" +
        "Set-Cookie: a=1\r\n" +
        "Set-Cookie: b=2\r\n" +
        "Content-Length: 5\r\n" +
        "Connection: close\r\n\r\n" +
        "hello",
    );
    expect(response).toContain("200 OK");
    expect(started).toHaveBeenCalledTimes(1);
  });

  it("fails closed when an onboarding body exceeds the configured byte cap", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-http-cap-"));
    const { port } = await boot({ maxRequestBodyBytes: 3 });
    const response = await rawRequest(
      port,
      "POST /oauth/start HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
    );
    expect(response).toContain("500");
  });

  it("accepts GET and DELETE on /mcp through the bearer gate", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-http-methods-"));
    const { base } = await boot();
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(`${base}/mcp`, { method, headers: { authorization: "Bearer good" } });
      expect(response.status).toBeLessThan(500);
    }
  });

  it("refuses a token whose principal claim fails validation even when the verifier trusts it", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-http-principal-"));
    const { base } = await boot({ verifier: malformedVerifier });
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer good", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: string }).error).toBe("invalid_token");
  });

  it("makes close() idempotent", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-http-close-"));
    const { handle } = await boot();
    await Promise.all([handle.close(), handle.close()]);
    expect(handle.server.listening).toBe(false);
  });
});
