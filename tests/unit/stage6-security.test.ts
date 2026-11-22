/**
 * Stage 6 S8 — security regression suite for the HTTP / OAuth / multi-user
 * surface. Every test asserts an actual security invariant, not a code shape:
 *
 *  - credentials are never accepted from query strings;
 *  - tokens/secrets never appear in `_meta`, error bodies or captured stderr;
 *  - two principals cannot cross-read cache, onboarding state or token records;
 *  - bearer rejection cases, host-header injection, oversized bodies,
 *    algorithm confusion and replayed state all fail closed;
 *  - a restricted principal cannot invoke a tool hidden from its scope.
 */

import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryTransport, OAuthError, OAuthErrorCode, type OAuthTokenVerifier as SdkVerifier } from "@modelcontextprotocol/server";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { Client } from "@modelcontextprotocol/client";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";

import { loadConfig, computeScopesForGates, type AppConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logger.js";
import {
  buildDependencies,
  getOrCreatePerPrincipalServer,
  ServerInstanceCache,
} from "../../src/server.js";
import { principalId, type Principal } from "../../src/auth/principal.js";
import {
  authenticateAuthorizationHeader,
  bearerTokenFromHeader,
  OAuthTokenVerifier,
  type VerifierConfig,
} from "../../src/auth/verify.js";
import {
  InMemoryOnboardingStateStore,
  completeForPrincipal,
  startForPrincipal,
  type OnboardingDeps,
} from "../../src/auth/onboarding.js";
import { ResponseCache, userCacheKey } from "../../src/services/cache.js";
import { runWithContext } from "../../src/util/request-context.js";
import { FileTokenStore } from "../../src/store/token-store.js";
import { Keyring, makeAuthRequiredError } from "../../src/store/keyring.js";
import { startHttpServer, type AuthSurface, type HttpServerHandle } from "../../src/http.js";

const ISSUER = "https://issuer.example";
const PUBLIC_URL = "http://127.0.0.1:3000";
const ALL_GATES = { write: true, interactions: true, messages: true, mod: true };
const FULL_SCOPES = computeScopesForGates(ALL_GATES);
const READ_SCOPES = ["identity", "read", "history", "mysubreddits", "privatemessages"];
const SECRET = "SECRET-DO-NOT-LEAK-1f2e3d4c5b6a";

const TOKEN_FULL = "token-full";
const TOKEN_READ = "token-read";
const principalFull: Principal = {
  id: principalId(ISSUER, "alice"), issuer: ISSUER, subject: "alice", redditScopes: FULL_SCOPES,
};
const principalRead: Principal = {
  id: principalId(ISSUER, "bob"), issuer: ISSUER, subject: "bob", redditScopes: READ_SCOPES,
};
const principals: Record<string, Principal> = {
  [TOKEN_FULL]: principalFull,
  [TOKEN_READ]: principalRead,
};

const mockVerifier: SdkVerifier = {
  async verifyAccessToken(token: string) {
    const principal = principals[token];
    if (!principal) throw new OAuthError(OAuthErrorCode.InvalidToken, "invalid token");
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
    protectedResourceMetadata: (config) =>
      Promise.resolve(
        new Response(
          JSON.stringify({ resource: config.publicUrl, authorization_servers: [config.oauthIssuer] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    authorizationServerMetadata: (config) =>
      Promise.resolve(new Response(JSON.stringify({ issuer: config.oauthIssuer }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })),
    isOnboardingPath: (p: string) => p === "/oauth/start" || p === "/oauth/callback",
    onboardingStart: () => Promise.resolve(new Response("started", { status: 200 })),
    onboardingCallback: () => Promise.resolve(new Response("ok", { status: 200 })),
    ...overrides,
  };
}

let dir: string;
const handles: HttpServerHandle[] = [];
const clients: Client[] = [];
const stdioHandles: StdioServerHandle[] = [];

function makeConfig(overrides: Record<string, string> = {}): AppConfig {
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
      ...overrides,
    },
    {
      requireHttpConfig: true,
      authFilePath: path.join(dir, "auth.json"),
      auditLogPath: path.join(dir, "audit.jsonl"),
    },
  );
}

function captureOutput(secrets: readonly string[] = []) {
  let output = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString("utf8");
      callback();
    },
  });
  return {
    logger: createLogger("info", stream, { secrets }),
    read: async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      return output;
    },
  };
}

async function boot(options: {
  surface?: AuthSurface;
  env?: Record<string, string>;
  maxBody?: number;
  output?: ReturnType<typeof captureOutput>;
} = {}) {
  const capture = options.output ?? captureOutput([SECRET]);
  const config = makeConfig(options.env);
  const handle = await startHttpServer(config, capture.logger, buildDependencies, {
    host: "127.0.0.1",
    port: 0,
    verifier: mockVerifier,
    authSurface: options.surface ?? makeAuthSurface(),
    jwksProbe: async () => true,
    drainTimeoutMs: 2_000,
    ...(options.maxBody !== undefined ? { maxRequestBodyBytes: options.maxBody } : {}),
  });
  handles.push(handle);
  const address = handle.server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${address.port}`, readLog: capture.read };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "s8-security-"));
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  for (const handle of stdioHandles.splice(0)) await handle.close().catch(() => undefined);
  for (const handle of handles.splice(0)) await handle.close().catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("HTTP request boundary", () => {
  it("rejects credentials in query strings with a secret-free 400 response", async () => {
    const { base, readLog } = await boot();
    for (const key of ["token", "access_token", "authorization", "bearer", "jwt", "code", "client_secret", "refresh_token", "auth"]) {
      const response = await fetch(`${base}/mcp?${key}=${encodeURIComponent(SECRET)}`, {
        headers: { Authorization: `Bearer ${TOKEN_FULL}` },
      });
      expect(response.status, key).toBe(400);
      const body = await response.text();
      expect(body).not.toContain(SECRET);
      expect(body).toContain("query string");
      expect(body).not.toContain("_meta");
    }
    expect(await readLog()).not.toContain(SECRET);
  });

  it("rejects forged Host, forwarded-host and Origin headers", async () => {
    const { base } = await boot();
    const wellKnown = `${base}/.well-known/oauth-protected-resource`;
    // Forwarded headers are ignored unless MCP_TRUST_PROXY is set.
    expect((await fetch(wellKnown, { headers: { "x-forwarded-host": "evil.example" } })).status).toBe(200);

    // A real (raw) Host header cannot be spoofed into the allow-list.
    const forgedHost = await rawGet(base, "/.well-known/oauth-protected-resource", { host: "evil.example" });
    expect(forgedHost.status).toBe(403);
    expect(forgedHost.body).not.toContain(SECRET);

    const trusted = await boot({ env: {
      MCP_TRUST_PROXY: "true",
      MCP_ALLOWED_HOSTS: "trusted.example",
      MCP_ALLOWED_ORIGINS: "https://trusted.example",
    } });
    const trustedUrl = `${trusted.base}/.well-known/oauth-protected-resource`;
    expect((await fetch(trustedUrl, { headers: { "x-forwarded-host": "evil.example" } })).status).toBe(403);
    expect((await fetch(trustedUrl, { headers: { "x-forwarded-host": "trusted.example", origin: "https://evil.example" } })).status).toBe(403);
    expect((await fetch(trustedUrl, { headers: { "x-forwarded-host": "trusted.example", origin: "https://trusted.example" } })).status).toBe(200);
  });

  it("rejects an oversized body with a generic error and no echoed content", async () => {
    const { base, readLog } = await boot({ maxBody: 128 });
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${TOKEN_FULL}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { secret: SECRET, pad: "x".repeat(512) } }),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    const body = await response.text();
    expect(body).not.toContain(SECRET);
    expect(await readLog()).not.toContain(SECRET);
  });

  it("never leaks the bearer token into 401 challenges, `_meta` or logs", async () => {
    const { base, readLog } = await boot();
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect([401, 403]).toContain(response.status);
    const body = await response.text();
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain("_meta");
    expect(response.headers.get("www-authenticate") ?? "").not.toContain(SECRET);
    expect(await readLog()).not.toContain(SECRET);
  });

  it("a thrown secret-bearing error becomes a generic 500 with scrubbed logs", async () => {
    const surface = makeAuthSurface({
      onboardingStart: () => Promise.reject(new Error(`upstream failed with ${SECRET}`)),
    });
    const { base, readLog } = await boot({ surface });
    const response = await fetch(`${base}/oauth/start`, {
      headers: { Authorization: `Bearer ${TOKEN_FULL}` },
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    const body = await response.text();
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain("_meta");
    expect(await readLog()).not.toContain(SECRET);
  });
});

describe("bearer rejection and algorithm confusion", () => {
  it("rejects empty, non-Bearer, malformed, multi-token and oversized headers", () => {
    for (const header of ["", "Basic abc", "Bearer", "Bearer a b", `Bearer ${"a".repeat(9_000)}`]) {
      expect(() => bearerTokenFromHeader(header)).toThrow();
    }
    expect(() => bearerTokenFromHeader("Bearer abc.def.ghi")).not.toThrow();
  });

  it("rejects HS256 and alg=none tokens even when RS256 keys are pinned", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256", { modulusLength: 2048 });
    const jwk = await exportJWK(publicKey);
    jwk.kid = "k1";
    jwk.alg = "RS256";
    const cfg: VerifierConfig = {
      oauthIssuer: ISSUER,
      oauthAudience: PUBLIC_URL,
      publicUrl: PUBLIC_URL,
      devInsecureHttp: true,
    };
    const verifier = new OAuthTokenVerifier(cfg, { jwks: { keys: [jwk] } });
    const claims = {
      iss: ISSUER,
      sub: "user-1",
      aud: PUBLIC_URL,
      exp: Math.floor(Date.now() / 1000) + 600,
    };
    const hs = await new SignJWT(claims).setProtectedHeader({ alg: "HS256", kid: "k1" }).sign(new TextEncoder().encode(SECRET));
    const header = Buffer.from(JSON.stringify({ alg: "none", kid: "k1" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    for (const token of [hs, `${header}.${payload}.`]) {
      await expect(verifier.verifyAccessToken(token)).rejects.toMatchObject({ code: OAuthErrorCode.InvalidToken });
    }
    // Sanity: a correctly signed RS256 token does verify.
    const ok = await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(privateKey);
    expect((await verifier.verifyAccessToken(ok)).expiresAt).toBeTypeOf("number");
  });

  it("authenticateAuthorizationHeader rejects an unverifiable token with a typed error", async () => {
    const cfg: VerifierConfig = {
      oauthIssuer: ISSUER,
      oauthAudience: PUBLIC_URL,
      publicUrl: PUBLIC_URL,
      devInsecureHttp: true,
    };
    await expect(
      authenticateAuthorizationHeader(`Bearer ${SECRET}`, cfg, {
        jwks: { keys: [{ kty: "RSA", kid: "unrelated" }] },
      }),
    ).rejects.toMatchObject({ code: OAuthErrorCode.InvalidToken });
  });
});

describe("two principals cannot cross-read state", () => {
  const A = principalFull;
  const B = principalRead;

  it("user-scoped cache entries are isolated by principal id", async () => {
    const cache = new ResponseCache(loadConfig({}).cache, () => 0);
    const key = (p: Principal) => userCacheKey(p.id, "user", "/api/v1/me");
    cache.set("user", key(A), { owner: "A" });
    cache.set("user", key(B), { owner: "B" });
    const readA = await runWithContext({ scope: { requiredScopes: [] }, principal: A }, () => cache.get("user", key(A)));
    const readB = await runWithContext({ scope: { requiredScopes: [] }, principal: B }, () => cache.get("user", key(B)));
    expect(readA).toEqual({ owner: "A" });
    expect(readB).toEqual({ owner: "B" });
    cache.invalidateUserScoped(B.id);
    expect(cache.get("user", key(A))).toEqual({ owner: "A" });
    expect(cache.get("user", key(B))).toBeUndefined();
  });

  function onboardingHarness(): OnboardingDeps {
    const stateKey = Buffer.alloc(32, 7);
    return {
      config: {
        clientId: "client",
        clientSecret: SECRET,
        publicUrl: "https://mcp.example.com/mcp",
        tokenKey: "01234567890123456789012345678901",
        gates: ALL_GATES,
      },
      stateKey,
      stateStore: new InMemoryOnboardingStateStore(),
      now: () => 1_800_000_000_000,
      rng: (size: number) => Buffer.alloc(size, 3),
      tokenStore: {
        link: async (_principalId: string) => ({ linkedAt: "2026-01-01T00:00:00.000Z" }),
      },
      tokenManager: {
        exchangeAuthorizationCode: async () => ({ refreshToken: "rt", accessToken: "at", scope: "identity read" }),
      },
      fetchImpl: async () => Response.json({ name: "redditor1" }),
    };
  }

  it("a state minted for A cannot complete B's link, and a replayed state is refused", async () => {
    const deps = onboardingHarness();
    const started = startForPrincipal(A, deps.config!, {}, deps);
    await expect(completeForPrincipal(started.state, "code-1", B, {}, deps)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    // The rejected attempt did not consume the nonce; A can still use it once.
    const first = await completeForPrincipal(started.state, "code-1", A, {}, deps);
    expect(first.ok).toBe(true);
    await expect(completeForPrincipal(started.state, "code-1", A, {}, deps)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  });

  it("token records are bound to their principal; metadata never carries secrets", async () => {
    const keyring = new Keyring({ kid: "k1", key: Buffer.alloc(32, 7) });
    const storeDir = path.join(dir, "tokens");
    const store = new FileTokenStore({ dir: storeDir, keyring });
    const tokens = { refreshToken: `refresh-${SECRET}`, redditUsername: "redditor1", grantedScopes: ["identity"] };
    await store.link(A.id, tokens);
    await store.link(B.id, { ...tokens, refreshToken: "refresh-B" });

    // A's file cannot be read as B (AAD binds the principal id).
    const aFile = path.join(storeDir, "users", `${createSha256(A.id)}.json`);
    const bFile = path.join(storeDir, "users", `${createSha256(B.id)}.json`);
    writeFileSync(bFile, readFileSync(aFile));
    await expect(store.get(B.id)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    expect(makeAuthRequiredError().message).toContain("Re-link");

    for (const row of await store.list()) {
      expect(JSON.stringify(row)).not.toContain("refresh");
      expect(JSON.stringify(row)).not.toContain(SECRET);
      expect(JSON.stringify(row)).not.toContain("ciphertext");
      expect(JSON.stringify(row)).not.toContain("nonce");
    }
  });

  it("a restricted principal cannot invoke a hidden tool on another principal's server", async () => {
    const config = makeConfig();
    const deps = await buildDependencies({ config, logger: createLogger("silent") });
    const cache = new ServerInstanceCache(10);
    const restrictedPrincipal: Principal = { ...A, redditScopes: READ_SCOPES };
    const restricted = getOrCreatePerPrincipalServer(deps, restrictedPrincipal, cache);
    const full = getOrCreatePerPrincipalServer(deps, principalFull, cache);
    expect(full).not.toBe(restricted);

    async function connect(factory: () => ReturnType<typeof getOrCreatePerPrincipalServer>): Promise<Client> {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const handle = serveStdio(factory, { transport: serverTransport, legacy: "serve" });
      const client = new Client(
        { name: "security-regression", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      await client.connect(clientTransport);
      clients.push(client);
      stdioHandles.push(handle);
      return client;
    }

    const restrictedClient = await connect(() => restricted);
    const fullClient = await connect(() => full);
    const restrictedNames = (await restrictedClient.listTools()).tools.map((tool) => tool.name);
    expect(restrictedNames).toContain("reddit_get_me");
    expect(restrictedNames).not.toContain("reddit_submit_post");
    expect((await fullClient.listTools()).tools.map((tool) => tool.name)).toContain("reddit_submit_post");
    await expect(
      restrictedClient.callTool({ name: "reddit_submit_post", arguments: { subreddit: "test", title: "hi", kind: "self", text: "body" } }),
    ).rejects.toThrow(/not found/i);
  });
});

function createSha256(value: string): string {
  // Local helper so the test does not depend on store internals for filenames.
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Raw Node request: unlike fetch, it lets us set a forged Host header. */
function rawGet(base: string, pathname: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: url.hostname, port: Number(url.port), path: pathname, method: "GET", headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}
