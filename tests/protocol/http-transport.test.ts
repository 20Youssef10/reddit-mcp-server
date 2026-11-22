/**
 * Stage 6 S7 — Streamable HTTP transport (stateless) over loopback.
 *
 * Boots the real `startHttpServer` on an ephemeral port and drives it with the
 * SDK's own HTTP client. All security boundaries are exercised over the wire:
 * bearer gate, health endpoints, PRM discovery, per-principal tool surfaces,
 * token-in-query rejection, graceful drain and fail-fast config validation.
 *
 * The verifier and discovery/onboarding surface are injected (the real ones
 * are owned by the parallel OAuth agent), so this suite stays hermetic.
 */

import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { OAuthError, OAuthErrorCode, type OAuthTokenVerifier as SdkVerifier } from "@modelcontextprotocol/server";

import { loadConfig, computeScopesForGates, type AppConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logger.js";
import { buildDependencies } from "../../src/server.js";
import { principalId, type Principal } from "../../src/auth/principal.js";
import {
  InMemoryOnboardingStateStore,
  ONBOARDING_CALLBACK_PATH,
  REDDIT_ME_URL,
  onboardingCallback as realOnboardingCallback,
  onboardingStart as realOnboardingStart,
  startForPrincipal as realStartForPrincipal,
  type OnboardingDeps,
} from "../../src/auth/onboarding.js";
import { isClosed, startHttpServer, type AuthSurface, type HttpServerHandle } from "../../src/http.js";

const ISSUER = "https://issuer.example";
const PUBLIC_URL = "http://127.0.0.1:3000";
const ALL_GATES = { write: true, interactions: true, messages: true, mod: true };
const FULL_SCOPES = computeScopesForGates(ALL_GATES);
const READ_SCOPES = ["identity", "read", "history", "mysubreddits", "privatemessages"];

const TOKEN_FULL = "token-full";
const TOKEN_READ = "token-read";
const TOKEN_WRONG_AUD = "token-wrong-aud";
const TOKEN_BAD = "not-a-real-token";

const principals: Record<string, Principal> = {
  [TOKEN_FULL]: {
    id: principalId(ISSUER, "alice"),
    issuer: ISSUER,
    subject: "alice",
    redditScopes: FULL_SCOPES,
  },
  [TOKEN_READ]: {
    id: principalId(ISSUER, "bob"),
    issuer: ISSUER,
    subject: "bob",
    redditScopes: READ_SCOPES,
  },
};

const mockVerifier: SdkVerifier = {
  async verifyAccessToken(token: string) {
    const principal = principals[token];
    if (token === TOKEN_WRONG_AUD) {
      return {
        token,
        clientId: "test-client",
        scopes: FULL_SCOPES,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        resource: new URL("https://evil.example"),
        extra: { principal: principals[TOKEN_FULL] },
      };
    }
    if (principal === undefined) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, "invalid token");
    }
    return {
      token,
      clientId: "test-client",
      scopes: principal.redditScopes ?? [],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      resource: new URL(PUBLIC_URL),
      extra: { principal },
    };
  },
};

function makeAuthSurface(overrides: Partial<AuthSurface> = {}): AuthSurface {
  return {
    protectedResourceMetadata: (config: AppConfig) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            resource: config.publicUrl,
            authorization_servers: [config.oauthIssuer],
            scopes_supported: ["mcp"],
            bearer_methods_supported: ["header"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    authorizationServerMetadata: (config: AppConfig) =>
      Promise.resolve(
        new Response(JSON.stringify({ issuer: config.oauthIssuer }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    isOnboardingPath: (pathname: string) => pathname === "/oauth/start" || pathname === "/oauth/callback",
    onboardingStart: async () => new Response("started", { status: 200 }),
    onboardingCallback: async () => new Response("ok", { status: 200 }),
    ...overrides,
  };
}

let dir: string;
const handles: HttpServerHandle[] = [];
const clients: Client[] = [];

function makeConfig(): AppConfig {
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
      REDDIT_ENABLE_WRITE: "true",
      REDDIT_ENABLE_INTERACTIONS: "true",
      REDDIT_ENABLE_MESSAGES: "true",
      REDDIT_ENABLE_MOD: "true",
    },
    {
      requireHttpConfig: true,
      authFilePath: path.join(dir, "auth.json"),
      auditLogPath: path.join(dir, "audit.jsonl"),
    },
  );
}

async function boot(
  surface: AuthSurface | "default" = makeAuthSurface(),
  jwksProbe: () => Promise<boolean> = async () => true,
) {
  const config = makeConfig();
  const handle = await startHttpServer(config, createLogger("silent"), buildDependencies, {
    host: "127.0.0.1",
    port: 0,
    verifier: mockVerifier,
    ...(surface === "default" ? {} : { authSurface: surface }),
    jwksProbe,
    drainTimeoutMs: 2_000,
  });
  handles.push(handle);
  const address = handle.server.address() as AddressInfo;
  return { handle, base: `http://127.0.0.1:${address.port}` };
}

async function connect(base: string, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    authProvider: { token: async () => token },
  });
  const client = new Client(
    { name: "http-transport-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(transport);
  clients.push(client);
  return client;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  for (const handle of handles.splice(0)) await handle.close().catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("Stage 6 Streamable HTTP transport", () => {
  it("boots, completes initialize + tools/list with a valid bearer token, and never writes stdout", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "http-transport-"));
    const stdout = vi.spyOn(process.stdout, "write");
    try {
      const { base } = await boot();
      const client = await connect(base, TOKEN_FULL);
      const listed = await client.listTools();
      // Full profile + all gates + full principal scopes = the 39-tool surface.
      expect(listed.tools).toHaveLength(39);
      expect(listed.tools.map((tool) => tool.name)).toContain("reddit_submit_post");
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
    }
  });

  it("rejects unauthenticated MCP requests with a Bearer challenge; health endpoints need no token", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "http-transport-"));
    const { base } = await boot();
    const unauthenticated = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("www-authenticate")).toMatch(/^Bearer/);
    expect(unauthenticated.headers.get("www-authenticate")).toContain("resource_metadata");

    const live = await fetch(`${base}/healthz`);
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual({ status: "ok" });

    const ready = await fetch(`${base}/readyz`);
    expect(ready.status).toBe(200);
    const readyBody = (await ready.json()) as { checks: Record<string, string> };
    expect(readyBody.checks).toMatchObject({ config: "ok", key: "ok", tokenStore: "ok", jwks: "ok" });
  });

  it("serves the protected-resource metadata document and rejects wrong audience tokens", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "http-transport-"));
    const { base } = await boot();
    const prm = await fetch(`${base}/.well-known/oauth-protected-resource`);
    expect(prm.status).toBe(200);
    const document = (await prm.json()) as Record<string, unknown>;
    expect(document.resource).toBe(PUBLIC_URL);
    expect(document.authorization_servers).toContain(ISSUER);

    const badAudience = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN_WRONG_AUD}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(badAudience.status).toBe(401);

    const badToken = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN_BAD}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    expect(badToken.status).toBe(401);
  });

  it("serves the real OAuth-agent discovery documents without injection", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "http-transport-"));
    const { base } = await boot("default");
    const prm = await fetch(`${base}/.well-known/oauth-protected-resource`);
    expect(prm.status).toBe(200);
    const document = (await prm.json()) as Record<string, unknown>;
    // RFC 8707 resource identifiers are compared ignoring one trailing slash.
    expect(new URL(String(document.resource)).href.replace(/\/$/, "")).toBe(PUBLIC_URL);
    expect(document.authorization_servers).toContain(ISSUER);

    const as = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(as.status).toBe(200);
    expect(((await as.json()) as Record<string, unknown>).issuer).toBe(ISSUER);
  });

  it("gives two principals with different scopes different tools/list surfaces", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "http-transport-"));
    const { base } = await boot();
    const full = await connect(base, TOKEN_FULL);
    const restricted = await connect(base, TOKEN_READ);

    const fullNames = (await full.listTools()).tools.map((tool) => tool.name);
    const restrictedNames = (await restricted.listTools()).tools.map((tool) => tool.name);
    expect(fullNames).toHaveLength(39);
    expect(fullNames).toContain("reddit_submit_post");
    expect(restrictedNames).not.toContain("reddit_submit_post");
    expect(restrictedNames).not.toContain("reddit_vote");
    expect(restrictedNames.length).toBeLessThan(fullNames.length);
  });

  it("rejects credentials placed in query strings", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "http-transport-"));
    const { base } = await boot();
    const response = await fetch(`${base}/mcp?access_token=${TOKEN_FULL}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN_FULL}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
    });
    expect(response.status).toBe(400);
  });

  it("routes code/state on the exact OAuth callback to onboarding, rejecting them everywhere else", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "http-transport-"));

    // A real RS256 JWT lets the real onboarding handler authenticate the
    // browser-style redirect without weakening any of its security checks.
    const { publicKey, privateKey } = await generateKeyPair("RS256", { modulusLength: 2048 });
    const jwk = await exportJWK(publicKey);
    jwk.kid = "http-callback-test";
    jwk.alg = "RS256";
    jwk.use = "sig";
    const jwt = await new SignJWT({
      iss: ISSUER,
      sub: "alice",
      aud: PUBLIC_URL,
      exp: Math.floor(Date.now() / 1000) + 600,
      scope: "identity read",
    })
      .setProtectedHeader({ alg: "RS256", kid: "http-callback-test" })
      .sign(privateKey);

    const deps: OnboardingDeps = {
      stateKey: Buffer.alloc(32, 9),
      stateStore: new InMemoryOnboardingStateStore(),
      now: () => Date.now(),
      rng: (size: number) => Buffer.alloc(size, 4),
      verifierOptions: { jwks: { keys: [jwk] } },
      tokenManager: {
        exchangeAuthorizationCode: async () => ({
          refreshToken: "rt-http-only",
          accessToken: "at-http-only",
          scope: "identity read",
        }),
      },
      tokenStore: {
        link: async () => ({ linkedAt: "2026-01-01T00:00:00.000Z" }),
        markNeedsRelink: async () => undefined,
      },
      fetchImpl: async (url: string) => {
        if (url !== REDDIT_ME_URL) throw new Error(`unexpected fetch: ${url}`);
        return Response.json({ name: "redditor1" });
      },
    };

    // Delegate to the REAL onboarding handlers; only dependency injection is
    // supplied, never a substitute for state validation.
    const surface = makeAuthSurface({
      onboardingStart: (request, config) => realOnboardingStart(request, config, deps),
      onboardingCallback: (request, config) => realOnboardingCallback(request, config, deps),
    });
    const { base } = await boot(surface);

    // Mint the state exactly as the real start flow does. HMAC signature,
    // principal/redirect binding, expiry and single-use remain fully enforced.
    const principal = principals[TOKEN_FULL]!;
    const state = realStartForPrincipal(principal, makeConfig(), {}, deps).state;
    expect(ONBOARDING_CALLBACK_PATH).toBe("/oauth/callback");
    const authorization = `Bearer ${jwt}`;

    const accepted = await fetch(
      `${base}${ONBOARDING_CALLBACK_PATH}?code=reddit-code-1&state=${encodeURIComponent(state)}`,
      { headers: { authorization } },
    );
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    const acceptedBody = await accepted.text();
    expect(JSON.parse(acceptedBody)).toMatchObject({ ok: true, reddit_username: "redditor1" });
    expect(acceptedBody).not.toContain("rt-http-only");
    expect(acceptedBody).not.toContain("at-http-only");

    const tampered = `${state.slice(0, -1)}${state.endsWith("A") ? "B" : "A"}`;
    const rejected = await fetch(
      `${base}${ONBOARDING_CALLBACK_PATH}?code=reddit-code-2&state=${encodeURIComponent(tampered)}`,
      { headers: { authorization } },
    );
    // Onboarding itself rejects the bad HMAC (AUTH_REQUIRED -> 401), proving
    // the transport did not short-circuit or bypass its validation.
    expect(rejected.status).toBe(401);

    // The very same query on any other path is still a transport-level 400.
    const otherPaths = [
      "/mcp",
      "/healthz",
      "/readyz",
      "/oauth/start",
      "/onboarding/callback",
      "/.well-known/oauth-protected-resource",
    ];
    for (const target of otherPaths) {
      const isMcp = target === "/mcp";
      const response = await fetch(`${base}${target}?code=reddit-code-1&state=${encodeURIComponent(state)}`, {
        method: isMcp ? "POST" : "GET",
        headers: { authorization, ...(isMcp ? { "content-type": "application/json" } : {}) },
        ...(isMcp ? { body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }) } : {}),
      });
      expect(response.status, `${target} must still reject query credentials`).toBe(400);
    }
  });

  it("drains in-flight requests before closing the listener", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "http-transport-"));
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const surface = makeAuthSurface({
      protectedResourceMetadata: async () => {
        started();
        await held;
        return new Response("{}", { status: 200 });
      },
    });
    const { handle, base } = await boot(surface);
    const pending = fetch(`${base}/.well-known/oauth-protected-resource`);

    try {
      // Wait until the handler is actually executing, not a fixed delay.
      await requestStarted;
      expect(handle.inFlight()).toBeGreaterThan(0);

      let closed = false;
      const closing = handle.close().then(() => {
        closed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(closed).toBe(false);

      release();
      expect((await pending).status).toBe(200);
      await closing;
      expect(isClosed(handle)).toBe(true);
    } finally {
      release();
      await pending.catch(() => undefined);
    }
  });

  it("validates X-Forwarded-Host and Origin only when MCP_TRUST_PROXY is set", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "http-transport-"));
    const config = {
      ...makeConfig(),
      allowedHosts: ["trusted.example"],
      allowedOrigins: ["https://trusted.example"],
      trustProxy: true,
    };
    const handle = await startHttpServer(config, createLogger("silent"), buildDependencies, {
      host: "127.0.0.1",
      port: 0,
      verifier: mockVerifier,
      authSurface: makeAuthSurface(),
      jwksProbe: async () => true,
    });
    handles.push(handle);
    const address = handle.server.address() as AddressInfo;
    const wellKnown = `http://127.0.0.1:${address.port}/.well-known/oauth-protected-resource`;

    expect((await fetch(wellKnown, { headers: { "x-forwarded-host": "evil.example" } })).status).toBe(403);
    expect((await fetch(wellKnown, { headers: { "x-forwarded-host": "trusted.example" } })).status).toBe(200);
    expect(
      (await fetch(wellKnown, { headers: { "x-forwarded-host": "trusted.example", origin: "https://evil.example" } }))
        .status,
    ).toBe(403);
    expect(
      (await fetch(wellKnown, { headers: { "x-forwarded-host": "trusted.example", origin: "https://trusted.example" } }))
        .status,
    ).toBe(200);
  });

  it("ignores forwarded headers without MCP_TRUST_PROXY and refuses non-loopback binds", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "http-transport-"));
    // Default allowed hosts include loopback; a spoofed forwarded host must be
    // ignored because trustProxy is false, so the request is still accepted.
    const { base } = await boot();
    const response = await fetch(`${base}/.well-known/oauth-protected-resource`, {
      headers: { "x-forwarded-host": "evil.example" },
    });
    expect(response.status).toBe(200);

    await expect(
      startHttpServer(makeConfig(), createLogger("silent"), buildDependencies, {
        host: "0.0.0.0",
        port: 0,
        verifier: mockVerifier,
      }),
    ).rejects.toThrow(/non-loopback binding requires an explicit opt-in/);
  });

  it("fails fast with one aggregated, actionable error when HTTP config is incomplete", () => {
    expect(() => loadConfig({ MCP_TRANSPORT: "http" }, { requireHttpConfig: true })).toThrow(
      /MCP_PUBLIC_URL is required[\s\S]*MCP_OAUTH_ISSUER is required[\s\S]*MCP_OAUTH_AUDIENCE is required[\s\S]*token key is required/,
    );
  });
});
