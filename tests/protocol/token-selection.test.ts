/**
 * Stage 6 gap closure — end-to-end proof that two Bearer principals calling
 * the SAME HTTP MCP tool reach Reddit with two different stored user tokens.
 *
 * Boots the real Streamable HTTP transport with an injected verifier, token
 * store and fetch layer. The HTTP handler binds the verified principal in ALS;
 * the per-principal provider must pick that principal's encrypted record.
 */

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { OAuthError, OAuthErrorCode, type OAuthTokenVerifier as SdkVerifier } from "@modelcontextprotocol/server";
import { loadConfig, type AppConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logger.js";
import { principalId, type Principal } from "../../src/auth/principal.js";
import { buildDependencies } from "../../src/server.js";
import { startHttpServer, type AuthSurface, type HttpServerHandle } from "../../src/http.js";
import { Keyring } from "../../src/store/keyring.js";
import { FileTokenStore } from "../../src/store/token-store.js";
import { createMockHttp, TOKEN_URL_SUBSTRING, type MockHttp } from "../fixtures/mock-http.js";
import { tokenResponseFixture } from "../fixtures/reddit.js";

const ISSUER = "https://issuer.example";
const PUBLIC_URL = "http://127.0.0.1:3000";
const SHARED_ENV_TOKEN = "shared-env-refresh-token";
const KEY = randomBytes(32);

const alice: Principal = {
  id: principalId(ISSUER, "alice"),
  issuer: ISSUER,
  subject: "alice",
  redditScopes: ["identity", "read"],
};
const bob: Principal = {
  id: principalId(ISSUER, "bob"),
  issuer: ISSUER,
  subject: "bob",
  redditScopes: ["identity", "read"],
};
const verifier: SdkVerifier = {
  async verifyAccessToken(token: string) {
    const principal = token === "alice-token" ? alice : token === "bob-token" ? bob : undefined;
    if (principal === undefined) throw new OAuthError(OAuthErrorCode.InvalidToken, "invalid token");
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

function authSurface(): AuthSurface {
  return {
    protectedResourceMetadata: (config: AppConfig) =>
      Promise.resolve(new Response(JSON.stringify({ resource: config.publicUrl }), { status: 200 })),
    authorizationServerMetadata: (config: AppConfig) =>
      Promise.resolve(new Response(JSON.stringify({ issuer: config.oauthIssuer }), { status: 200 })),
    isOnboardingPath: () => false,
    onboardingStart: () => Promise.resolve(new Response("noop", { status: 200 })),
    onboardingCallback: () => Promise.resolve(new Response("noop", { status: 200 })),
  };
}

let dir: string;
let store: FileTokenStore;
let mock: MockHttp;
let grants: URLSearchParams[];
let handle: HttpServerHandle | undefined;
let clients: Client[];

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "token-selection-http-"));
  store = new FileTokenStore({
    dir: path.join(dir, "tokens"),
    keyring: new Keyring({ kid: "test-kid", key: KEY }),
    clientId: "id",
    clientSecret: "secret",
    userAgent: "test-agent",
    warn: () => undefined,
  });
  await store.link(alice.id, {
    refreshToken: "refresh-alice",
    redditUsername: "alice_r",
    grantedScopes: ["identity", "read"],
  });
  await store.link(bob.id, {
    refreshToken: "refresh-bob",
    redditUsername: "bob_r",
    grantedScopes: ["identity", "read"],
  });
  grants = [];
  mock = createMockHttp([
    {
      method: "POST",
      match: TOKEN_URL_SUBSTRING,
      respond: ({ body }) => {
        const params = new URLSearchParams(body ?? "");
        grants.push(params);
        return {
          status: 200,
          body: tokenResponseFixture({ access_token: `access-for-${params.get("refresh_token")}` }),
        };
      },
    },
    { method: "GET", match: "/api/v1/me", status: 200, body: { name: "linked-user" } },
  ]);
  clients = [];
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  if (handle) await handle.close().catch(() => undefined);
  handle = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<string> {
  const config = loadConfig(
    {
      MCP_TRANSPORT: "http",
      MCP_PUBLIC_URL: PUBLIC_URL,
      MCP_OAUTH_ISSUER: ISSUER,
      MCP_OAUTH_AUDIENCE: PUBLIC_URL,
      MCP_DEV_INSECURE_HTTP: "true",
      MCP_TOKEN_KEY: KEY.toString("base64"),
      MCP_TOKEN_STORE_DIR: path.join(dir, "tokens"),
      REDDIT_CLIENT_ID: "id",
      REDDIT_CLIENT_SECRET: "secret",
      // Present on purpose: the test must prove neither principal uses it.
      REDDIT_REFRESH_TOKEN: SHARED_ENV_TOKEN,
      REDDIT_AUTH_FILE: path.join(dir, "auth.json"),
      REDDIT_AUDIT_LOG: path.join(dir, "audit.jsonl"),
      REDDIT_SAFEGUARD_FILE: path.join(dir, "safeguards.json"),
    },
    { requireHttpConfig: true, authFilePath: path.join(dir, "auth.json") },
  );
  handle = await startHttpServer(config, createLogger("silent"), (options) =>
    buildDependencies({ ...options, fetchImpl: mock.fetchImpl, tokenStore: store }), {
      host: "127.0.0.1",
      port: 0,
      verifier,
      authSurface: authSurface(),
      jwksProbe: async () => true,
      drainTimeoutMs: 2_000,
    },
  );
  return `http://127.0.0.1:${(handle.server.address() as AddressInfo).port}`;
}

async function callAs(base: string, bearer: string): Promise<void> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    authProvider: { token: async () => bearer },
  });
  const client = new Client(
    { name: "token-selection-protocol", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  clients.push(client);
  await client.connect(transport);
  const result = await client.callTool({ name: "reddit_get_me", arguments: {} });
  expect(result.isError).not.toBe(true);
  expect(JSON.stringify(result.content)).toContain("linked-user");
}

describe("HTTP tool-call token selection (over the wire)", () => {
  it("two Bearer principals produce two distinct Reddit Bearer tokens", async () => {
    const base = await boot();
    await callAs(base, "alice-token");
    await callAs(base, "bob-token");

    const refreshGrants = grants.filter((grant) => grant.get("grant_type") === "refresh_token");
    expect(refreshGrants.map((grant) => grant.get("refresh_token"))).toEqual([
      "refresh-alice",
      "refresh-bob",
    ]);
    for (const grant of refreshGrants) expect(grant.get("refresh_token")).not.toBe(SHARED_ENV_TOKEN);

    const bearers = mock.calls
      .filter((call) => call.url.includes("/api/v1/me"))
      .map((call) => call.headers["authorization"]);
    expect(bearers).toEqual(["Bearer access-for-refresh-alice", "Bearer access-for-refresh-bob"]);
  }, 30_000);
});
