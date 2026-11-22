/**
 * Stage 6 gap closure — per-principal Reddit token selection in the HTTP path.
 *
 * The old HTTP path shared ONE TokenManager (and its single env/0600 refresh
 * token) with every Bearer-authenticated principal. These tests prove that two
 * principals now reach Reddit with two DIFFERENT tokens from the encrypted
 * store, that missing/invalid links fail closed with AUTH_REQUIRED, that
 * rotation is persisted back to the encrypted store, and that the stdio path
 * still uses the single 0600 auth file.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, type AppConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logger.js";
import { principalId, type Principal } from "../../src/auth/principal.js";
import { readAuthFile, writeAuthFile } from "../../src/reddit/auth.js";
import { buildDependencies, type ServerDependencies } from "../../src/server.js";
import { Keyring } from "../../src/store/keyring.js";
import { FileTokenStore, type LinkTokens } from "../../src/store/token-store.js";
import { PerPrincipalTokenManagerProvider } from "../../src/store/per-principal-token-manager.js";
import { runWithContext } from "../../src/util/request-context.js";
import { createMockHttp, TOKEN_URL_SUBSTRING, type MockHttp } from "../fixtures/mock-http.js";
import { tokenResponseFixture } from "../fixtures/reddit.js";

const KEY = randomBytes(32);
const KEY_B64 = KEY.toString("base64");
const SHARED_ENV_TOKEN = "shared-env-refresh-token";
const AUTH_FILE_TOKEN = "stdio-auth-file-refresh-token";

const alice: Principal = principalFrom("alice");
const bob: Principal = principalFrom("bob");
const carol: Principal = principalFrom("carol");
const dave: Principal = principalFrom("dave");

function principalFrom(subject: string): Principal {
  return {
    id: principalId("https://issuer.example.com", subject),
    issuer: "https://issuer.example.com",
    subject,
  };
}

function link(refreshToken: string, username: string): LinkTokens {
  return { refreshToken, redditUsername: username, grantedScopes: ["identity", "read"] };
}

let dir: string;
let store: FileTokenStore;
let tokenMock: MockHttp;
let grants: URLSearchParams[];

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "token-selection-"));
  store = new FileTokenStore({
    dir: path.join(dir, "tokens"),
    keyring: new Keyring({ kid: "test-kid", key: KEY }),
    clientId: "id",
    clientSecret: "secret",
    userAgent: "test-agent",
    warn: () => undefined,
  });
  grants = [];
  tokenMock = createMockHttp([
    {
      method: "POST",
      match: TOKEN_URL_SUBSTRING,
      respond: ({ body }) => {
        const params = new URLSearchParams(body ?? "");
        grants.push(params);
        const refresh = params.get("refresh_token");
        return {
          status: 200,
          body: tokenResponseFixture({ access_token: `access-for-${refresh ?? "app"}` }),
        };
      },
    },
    { method: "GET", match: "/api/v1/me", status: 200, body: { name: "linked-user" } },
  ]);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function httpConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig(
    {
      MCP_TRANSPORT: "http",
      MCP_PUBLIC_URL: "https://mcp.example.com/reddit",
      MCP_OAUTH_ISSUER: "https://issuer.example.com",
      MCP_OAUTH_AUDIENCE: "reddit-mcp-server",
      MCP_TOKEN_KEY: KEY_B64,
      MCP_TOKEN_STORE_DIR: path.join(dir, "tokens"),
      REDDIT_CLIENT_ID: "id",
      REDDIT_CLIENT_SECRET: "secret",
      // Deliberately present: no test may ever fall back to this token.
      REDDIT_REFRESH_TOKEN: SHARED_ENV_TOKEN,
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

async function httpDeps(): Promise<ServerDependencies> {
  return buildDependencies({
    config: httpConfig(),
    logger: createLogger("silent"),
    fetchImpl: tokenMock.fetchImpl,
    tokenStore: store,
  });
}

async function userCall(deps: ServerDependencies, principal?: Principal): Promise<void> {
  const context = {
    scope: { requiredScopes: ["identity"] },
    ...(principal === undefined ? {} : { principal }),
  };
  await runWithContext(context, () => deps.reddit.getMyIdentity());
}

function subredditListing(name: string): Record<string, unknown> {
  return {
    kind: "Listing",
    data: { children: [{ kind: "t5", data: { name: `t5_${name}`, display_name: name, subscribers: 1 } }] },
  };
}

/** Bearer header from the most recent data request (not the token endpoint). */
function lastBearer(): string | undefined {
  const calls = tokenMock.calls.filter((call) => call.url.includes("/api/v1/me"));
  return calls.at(-1)?.headers["authorization"];
}

describe("HTTP per-principal Reddit token selection", () => {
  it("two principals use two distinct stored refresh tokens and never the shared env token", async () => {
    await store.link(alice.id, link("refresh-alice", "alice_r"));
    await store.link(bob.id, link("refresh-bob", "bob_r"));
    const deps = await httpDeps();
    expect(deps.tokenManagerProvider).toBeDefined();
    // The environment token must stay in the shared manager, unused below.
    expect(await deps.tokenManager.getRefreshToken()).toBe(SHARED_ENV_TOKEN);

    await userCall(deps, alice);
    const aliceBearer = lastBearer();
    await userCall(deps, bob);
    const bobBearer = lastBearer();

    expect(aliceBearer).toBe("Bearer access-for-refresh-alice");
    expect(bobBearer).toBe("Bearer access-for-refresh-bob");
    expect(aliceBearer).not.toBe(bobBearer);

    const refreshGrants = grants.filter((params) => params.get("grant_type") === "refresh_token");
    expect(refreshGrants.map((params) => params.get("refresh_token"))).toEqual([
      "refresh-alice",
      "refresh-bob",
    ]);
    for (const grant of refreshGrants) expect(grant.get("refresh_token")).not.toBe(SHARED_ENV_TOKEN);
  });

  it("a second call for the same principal reuses the cached manager (one token fetch)", async () => {
    await store.link(alice.id, link("refresh-alice", "alice_r"));
    const deps = await httpDeps();
    await userCall(deps, alice);
    await userCall(deps, alice);
    expect(grants.filter((grant) => grant.get("grant_type") === "refresh_token")).toHaveLength(1);
    expect(deps.tokenManagerProvider?.size).toBe(1);
  });

  it("missing record -> secret-free AUTH_REQUIRED with a re-link hint, no shared-token fallback", async () => {
    const deps = await httpDeps();
    const error = await userCall(deps, carol).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: "AUTH_REQUIRED" });
    expect((error as Error).message).toMatch(/re-link/i);
    expect((error as { hint?: string }).hint).toMatch(/link flow again/i);
    for (const secret of [SHARED_ENV_TOKEN, carol.id, "refresh_token="]) {
      expect(`${(error as Error).message}${(error as { hint?: string }).hint ?? ""}`).not.toContain(secret);
    }
    expect(grants).toHaveLength(0);
    expect(tokenMock.calls.filter((call) => call.url.includes("/api/v1/me"))).toHaveLength(0);
  });

  it("needsRelink record -> AUTH_REQUIRED, never a fallback to the shared token", async () => {
    await store.link(dave.id, link("refresh-dave", "dave_r"));
    await store.markNeedsRelink(dave.id);
    const deps = await httpDeps(); // fresh provider: no stale cached manager
    const error = await userCall(deps, dave).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: "AUTH_REQUIRED" });
    expect((error as Error).message).toMatch(/re-link/i);
    expect((error as { hint?: string }).hint).toBeTruthy();
    expect(grants).toHaveLength(0);
    expect(tokenMock.calls.filter((call) => call.url.includes("/api/v1/me"))).toHaveLength(0);
  });

  it("HTTP request without a verified principal fails closed (no shared token)", async () => {
    await store.link(alice.id, link("refresh-alice", "alice_r"));
    const deps = await httpDeps();
    const error = await userCall(deps).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: "AUTH_REQUIRED" });
    expect(grants).toHaveLength(0);
  });

  it("rotated refresh token is persisted to the ENCRYPTED store, not the 0600 auth file", async () => {
    await writeAuthFile(path.join(dir, "auth.json"), {
      version: 1,
      refreshToken: AUTH_FILE_TOKEN,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const rotating = createMockHttp([
      {
        method: "POST",
        match: TOKEN_URL_SUBSTRING,
        respond: ({ body }) => {
          const params = new URLSearchParams(body ?? "");
          grants.push(params);
          return {
            status: 200,
            body: tokenResponseFixture({
              access_token: "access-first",
              refresh_token: "rotated-alice-token",
            }),
          };
        },
      },
      { method: "GET", match: "/api/v1/me", status: 200, body: { name: "alice_r" } },
    ]);
    await store.link(alice.id, link("refresh-alice", "alice_r"));
    const deps = await buildDependencies({
      config: httpConfig(),
      logger: createLogger("silent"),
      fetchImpl: rotating.fetchImpl,
      tokenStore: store,
    });
    await userCall(deps, alice);

    expect(grants[0]?.get("refresh_token")).toBe("refresh-alice");
    expect((await store.get(alice.id)).refreshToken).toBe("rotated-alice-token");
    // The stdio-only rotation callback must not have touched the auth file.
    expect((await readAuthFile(path.join(dir, "auth.json")))?.refreshToken).toBe(AUTH_FILE_TOKEN);
    expect(fs.readFileSync(path.join(dir, "auth.json"), "utf8")).not.toContain("rotated-alice-token");
  });

  it("app-only calls remain on the shared manager in HTTP mode", async () => {
    await store.link(alice.id, link("refresh-alice", "alice_r"));
    await store.link(bob.id, link("refresh-bob", "bob_r"));
    tokenMock.push({ method: "GET", match: "/r/test/about", status: 200, body: subredditListing("test") });
    tokenMock.push({ method: "GET", match: "/r/test2/about", status: 200, body: subredditListing("test2") });
    const deps = await httpDeps();
    await runWithContext({ scope: { requiredScopes: [] }, principal: alice }, async () => {
      await deps.reddit.getSubreddit("test");
    });
    await runWithContext({ scope: { requiredScopes: [] }, principal: bob }, async () => {
      await deps.reddit.getSubreddit("test2");
    });
    const appGrants = grants.filter((grant) => grant.get("grant_type") === "client_credentials");
    expect(appGrants).toHaveLength(1); // one shared app token across both principals
    expect(grants.filter((grant) => grant.get("grant_type") === "refresh_token")).toHaveLength(0);
    const appBears = tokenMock.calls
      .filter((call) => call.url.includes("/r/test"))
      .map((call) => call.headers["authorization"]);
    expect(appBears).toEqual(["Bearer access-for-app", "Bearer access-for-app"]);
  });
});

describe("per-principal TokenManager cache", () => {
  function providerWith(capacity: number) {
    return new PerPrincipalTokenManagerProvider({
      config: httpConfig(),
      fetchImpl: tokenMock.fetchImpl,
      store,
      maxEntries: capacity,
    });
  }

  it("caches by principal id and evicts least-recently-used entries", async () => {
    for (const principal of [alice, bob, carol]) {
      await store.link(principal.id, link(`refresh-${principal.subject}`, principal.subject));
    }
    const provider = providerWith(2);
    const a1 = await provider.get(alice);
    expect(await provider.get(alice)).toBe(a1);
    await provider.get(bob);
    // Touch alice so bob becomes least-recently-used after carol arrives.
    await provider.get(alice);
    await provider.get(carol);

    expect(provider.size).toBe(2);
    expect(provider.has(bob.id)).toBe(false);
    expect(provider.has(alice.id)).toBe(true);
    expect(provider.has(carol.id)).toBe(true);
    expect(await provider.get(bob)).not.toBe(a1); // reloaded after eviction
  });

  it("exposes invalidate/clear and rejects a bad capacity", async () => {
    await store.link(alice.id, link("refresh-alice", "alice_r"));
    const provider = providerWith(1);
    await provider.get(alice);
    expect(provider.invalidate(alice.id)).toBe(true);
    expect(provider.size).toBe(0);
    expect(() => providerWith(0)).toThrow(/positive integer/);
  });
});

describe("stdio path remains unchanged", () => {
  it("uses the single shared manager and the 0600 auth file (no provider)", async () => {
    const authFilePath = path.join(dir, "auth.json");
    await writeAuthFile(authFilePath, {
      version: 1,
      refreshToken: AUTH_FILE_TOKEN,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const config = loadConfig(
      {
        REDDIT_CLIENT_ID: "id",
        REDDIT_CLIENT_SECRET: "secret",
        REDDIT_AUTH_FILE: authFilePath,
        REDDIT_AUDIT_LOG: path.join(dir, "audit.jsonl"),
        REDDIT_SAFEGUARD_FILE: path.join(dir, "safeguards.json"),
      },
      { authFilePath, auditLogPath: path.join(dir, "audit.jsonl") },
    );
    const deps = await buildDependencies({
      config,
      logger: createLogger("silent"),
      fetchImpl: tokenMock.fetchImpl,
    });
    expect(deps.tokenManagerProvider).toBeUndefined();

    // No ALS principal: the stdio manager reads the auth file directly.
    await deps.reddit.getMyIdentity();
    expect(lastBearer()).toBe(`Bearer access-for-${AUTH_FILE_TOKEN}`);
    expect(grants[0]?.get("refresh_token")).toBe(AUTH_FILE_TOKEN);
    expect(grants[0]?.get("refresh_token")).not.toBe(SHARED_ENV_TOKEN);
    expect(fs.statSync(authFilePath).mode & 0o777).toBe(0o600);
  });
});
