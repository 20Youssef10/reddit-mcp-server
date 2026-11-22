import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  TokenManager,
  readAuthFile,
  writeAuthFile,
  deleteAuthFile,
  persistRotatedRefreshToken,
} from "../../src/reddit/auth.js";
import type { RedditError } from "../../src/reddit/errors.js";
import { createMockHttp, TOKEN_URL_SUBSTRING } from "../fixtures/mock-http.js";
import { tokenResponseFixture } from "../fixtures/reddit.js";
import { loadConfig } from "../../src/config/index.js";
import { buildDependencies } from "../../src/server.js";
import type { Logger } from "../../src/logger.js";

function makeManager(overrides: Partial<ConstructorParameters<typeof TokenManager>[0]> = {}) {
  const mock = createMockHttp([
    {
      method: "POST",
      match: TOKEN_URL_SUBSTRING,
      respond: () => ({ status: 200, body: tokenResponseFixture() }),
    },
  ]);
  const manager = new TokenManager({
    clientId: "client-id",
    clientSecret: "client-secret",
    userAgent: "test-agent",
    authFilePath: "/tmp/does-not-exist-auth.json",
    fetchImpl: mock.fetchImpl,
    ...overrides,
  });
  return { manager, mock };
}

describe("TokenManager", () => {
  describe("app-only tokens", () => {
    it("mints client_credentials tokens and caches them until T-5min", async () => {
      const { manager, mock } = makeManager();
      const t1 = await manager.getAppToken();
      const t2 = await manager.getAppToken();
      expect(t1).toBe("access-token-xyz");
      expect(t2).toBe(t1);
      expect(mock.calls.filter((c) => c.url.includes("access_token"))).toHaveLength(1);
    });

    it("proactively refreshes before expiry (single-flight)", async () => {
      let now = 0;
      let minted = 0;
      const mock = createMockHttp([
        {
          method: "POST",
          match: TOKEN_URL_SUBSTRING,
          respond: () => {
            minted += 1;
            return { status: 200, body: tokenResponseFixture({ access_token: `token-${minted}` }) };
          },
        },
      ]);
      const manager = new TokenManager({
        clientId: "id",
        clientSecret: "secret",
        userAgent: "a",
        authFilePath: "/tmp/none.json",
        fetchImpl: mock.fetchImpl,
        now: () => now,
      });
      await manager.getAppToken();
      now = 55 * 60 * 1000; // 5 minutes before the 1h expiry
      await manager.getAppToken();
      expect(minted).toBe(2);
    });

    it("concurrent requests share one refresh (single-flight promise)", async () => {
      let minted = 0;
      const mock = createMockHttp([
        {
          method: "POST",
          match: TOKEN_URL_SUBSTRING,
          respond: () => {
            minted += 1;
            return { status: 200, body: tokenResponseFixture() };
          },
        },
      ]);
      const manager = new TokenManager({
        clientId: "id",
        clientSecret: "secret",
        userAgent: "a",
        authFilePath: "/tmp/none.json",
        fetchImpl: mock.fetchImpl,
      });
      await Promise.all([manager.getAppToken(), manager.getAppToken(), manager.getAppToken()]);
      expect(minted).toBe(1);
    });

    it("throws CONFIG_MISSING without credentials (AC-2 clean error)", async () => {
      const manager = new TokenManager({
        userAgent: "a",
        authFilePath: "/tmp/none.json",
        fetchImpl: async () => new Response("{}", { status: 200 }),
      });
      await expect(manager.getAppToken()).rejects.toMatchObject({ code: "CONFIG_MISSING" });
      const error = (await manager.getAppToken().catch((e: unknown) => e)) as RedditError;
      expect(error.toUserMessage()).toContain("REDDIT_CLIENT_ID");
    });

    it("maps 401 to AUTH_FAILED and 403 to AUTH_FAILED with registration hint", async () => {
      const mock401 = createMockHttp([
        { method: "POST", match: TOKEN_URL_SUBSTRING, status: 401, body: {} },
      ]);
      const m1 = new TokenManager({
        clientId: "id",
        clientSecret: "secret",
        userAgent: "a",
        authFilePath: "/tmp/none.json",
        fetchImpl: mock401.fetchImpl,
      });
      await expect(m1.getAppToken()).rejects.toMatchObject({ code: "AUTH_FAILED" });

      const mock403 = createMockHttp([
        { method: "POST", match: TOKEN_URL_SUBSTRING, status: 403, body: {} },
      ]);
      const m2 = new TokenManager({
        clientId: "id",
        clientSecret: "secret",
        userAgent: "a",
        authFilePath: "/tmp/none.json",
        fetchImpl: mock403.fetchImpl,
      });
      const error2 = (await m2.getAppToken().catch((e: unknown) => e)) as RedditError;
      expect(error2.message).toContain("Responsible Builder Policy");
    });
  });

  describe("user tokens", () => {
    it("requires user auth and points to login (AUTH_REQUIRED)", async () => {
      const { manager } = makeManager();
      await expect(manager.getUserToken()).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
      const error = (await manager.getUserToken().catch((e: unknown) => e)) as RedditError;
      expect(error.toUserMessage()).toContain("login");
    });

    it("uses the refresh_token grant for stored tokens", async () => {
      const { manager, mock } = makeManager({ refreshToken: "stored-refresh-token" });
      expect(await manager.hasUserAuth()).toBe(true);
      await manager.getUserToken();
      const call = mock.calls.find((c) => c.url.includes("access_token"));
      expect(call?.body).toContain("grant_type=refresh_token");
      expect(call?.body).toContain("refresh_token=stored-refresh-token");
      // Basic auth header present, no secret in the body
      expect(call?.headers["authorization"]).toMatch(/^Basic /);
      expect(call?.body).not.toContain("client-secret");
    });

    it("maps invalid_grant to a re-login error", async () => {
      const mock = createMockHttp([
        {
          method: "POST",
          match: TOKEN_URL_SUBSTRING,
          status: 400,
          body: { error: "invalid_grant" },
        },
      ]);
      const manager = new TokenManager({
        clientId: "id",
        clientSecret: "secret",
        userAgent: "a",
        refreshToken: "expired",
        authFilePath: "/tmp/none.json",
        fetchImpl: mock.fetchImpl,
      });
      const error = (await manager.getUserToken().catch((e: unknown) => e)) as RedditError;
      expect(error.code).toBe("AUTH_FAILED");
      expect(error.message).toContain("refresh token was rejected");
    });

    it("legacy password grant only when username+password set", async () => {
      const { manager, mock } = makeManager({
        legacyUsername: "user",
        legacyPassword: "pass",
      });
      await manager.getUserToken();
      const call = mock.calls.find((c) => c.url.includes("access_token"));
      expect(call?.body).toContain("grant_type=password");
      expect(call?.body).toContain("username=user");
    });
  });

  describe("auth file (0600)", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtemp();
    });
    afterEach(async () => {
      await fsp.rm(dir, { recursive: true, force: true });
    });

    function mkdtemp(): string {
      const d = path.join(os.tmpdir(), `auth-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      mkdirSync(d, { recursive: true });
      return d;
    }

    it("round-trips a record and records permissions 0600", async () => {
      const file = path.join(dir, "auth.json");
      await writeAuthFile(file, {
        version: 1,
        refreshToken: "rt-secret",
        username: "alice",
        scope: "identity read",
        createdAt: "now",
      });
      const stats = await fsp.stat(file);
      expect(stats.mode & 0o777).toBe(0o600);
      const record = await readAuthFile(file);
      expect(record?.refreshToken).toBe("rt-secret");
      expect(record?.username).toBe("alice");
    });

    it("loads refresh token + scopes from the file", async () => {
      const file = path.join(dir, "auth.json");
      await writeAuthFile(file, {
        version: 1,
        refreshToken: "file-refresh",
        username: "alice",
        scope: "identity read history",
        createdAt: "now",
      });
      const mock = createMockHttp([
        {
          method: "POST",
          match: TOKEN_URL_SUBSTRING,
          respond: () => ({ status: 200, body: tokenResponseFixture() }),
        },
      ]);
      const manager = new TokenManager({
        clientId: "id",
        clientSecret: "secret",
        userAgent: "a",
        authFilePath: file,
        fetchImpl: mock.fetchImpl,
      });
      expect(await manager.hasUserAuth()).toBe(true);
      expect(await manager.getGrantedScopes()).toEqual(["identity", "read", "history"]);
      expect(await manager.getUsername()).toBe("alice");
      await manager.getUserToken();
      expect(mock.calls.find((c) => c.url.includes("access_token"))?.body).toContain("file-refresh");
    });

    it("env refresh token takes precedence over the file", async () => {
      const file = path.join(dir, "auth.json");
      await writeAuthFile(file, {
        version: 1,
        refreshToken: "file-refresh",
        createdAt: "now",
      });
      const mock = createMockHttp([
        {
          method: "POST",
          match: TOKEN_URL_SUBSTRING,
          respond: () => ({ status: 200, body: tokenResponseFixture() }),
        },
      ]);
      const manager = new TokenManager({
        clientId: "id",
        clientSecret: "secret",
        userAgent: "a",
        refreshToken: "env-refresh",
        authFilePath: file,
        fetchImpl: mock.fetchImpl,
      });
      await manager.getUserToken();
      expect(mock.calls.find((c) => c.url.includes("access_token"))?.body).toContain("env-refresh");
      expect(await manager.getGrantedScopes()).toBeUndefined(); // env token: scope unknown
    });

    it("malformed files produce a CONFIG_MISSING re-login error", async () => {
      const file = path.join(dir, "auth.json");
      await fsp.writeFile(file, "not json", "utf8");
      const manager = new TokenManager({
        clientId: "id",
        clientSecret: "secret",
        userAgent: "a",
        authFilePath: file,
        fetchImpl: async () => new Response("{}", { status: 200 }),
      });
      await expect(manager.hasUserAuth()).rejects.toMatchObject({ code: "CONFIG_MISSING" });
    });

    it("logout deletes the file", async () => {
      const file = path.join(dir, "auth.json");
      await writeAuthFile(file, { version: 1, refreshToken: "x", createdAt: "now" });
      await deleteAuthFile(file);
      expect(await readAuthFile(file)).toBeUndefined();
    });
  });

  describe("authorization code exchange (login CLI)", () => {
    it("exchanges the code for a permanent refresh token", async () => {
      const mock = createMockHttp([
        {
          method: "POST",
          match: TOKEN_URL_SUBSTRING,
          respond: (request) => {
            if (!request.body?.includes("grant_type=authorization_code")) {
              throw new Error("expected authorization_code grant");
            }
            return {
              status: 200,
              body: tokenResponseFixture({
                access_token: "at",
                refresh_token: "the-refresh-token",
                scope: "identity read",
              }),
            };
          },
        },
      ]);
      const manager = new TokenManager({
        clientId: "id",
        clientSecret: "secret",
        userAgent: "a",
        authFilePath: "/tmp/none.json",
        fetchImpl: mock.fetchImpl,
      });
      const result = await manager.exchangeAuthorizationCode("the-code", "http://localhost:8888/callback");
      expect(result.refreshToken).toBe("the-refresh-token");
      expect(result.scope).toBe("identity read");
    });

    it("fails clearly when Reddit omits the refresh token", async () => {
      const mock = createMockHttp([
        {
          method: "POST",
          match: TOKEN_URL_SUBSTRING,
          status: 200,
          body: { access_token: "at", expires_in: 3600 },
        },
      ]);
      const manager = new TokenManager({
        clientId: "id",
        clientSecret: "secret",
        userAgent: "a",
        authFilePath: "/tmp/none.json",
        fetchImpl: mock.fetchImpl,
      });
      await expect(
        manager.exchangeAuthorizationCode("code", "http://localhost:8888/callback"),
      ).rejects.toMatchObject({ code: "AUTH_FAILED" });
    });
  });
});

/** F-02: rotated refresh tokens must never be dropped on the floor. */
describe("F-02: refresh-token rotation", () => {
  let dir: string;
  let authFile: string;

  beforeEach(() => {
    dir = path.join(os.tmpdir(), `rotation-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    authFile = path.join(dir, "auth.json");
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  async function seedAuthFile(refreshToken = "old-refresh"): Promise<void> {
    await writeAuthFile(authFile, {
      version: 1,
      refreshToken,
      username: "alice",
      scope: "identity read",
      createdAt: "t0",
    });
  }

  it("invokes the callback with the rotated token, persists 0600, and refreshes with it", async () => {
    await seedAuthFile();
    let now = 0;
    let minted = 0;
    const mock = createMockHttp([
      {
        method: "POST",
        match: TOKEN_URL_SUBSTRING,
        respond: () => {
          minted += 1;
          return {
            status: 200,
            body: tokenResponseFixture({
              access_token: `at-${minted}`,
              // Reddit rotates on the first grant only; the second is unchanged.
              refresh_token: minted === 1 ? "rotated-refresh" : undefined,
            }),
          };
        },
      },
    ]);
    const rotations: string[] = [];
    const manager = new TokenManager({
      clientId: "id",
      clientSecret: "secret",
      userAgent: "a",
      authFilePath: authFile,
      fetchImpl: mock.fetchImpl,
      now: () => now,
      onTokenRotated: async (token) => {
        rotations.push(token);
        // Mirrors the stdio wiring: persist through the 0600 auth-file path.
        await persistRotatedRefreshToken(authFile, token);
      },
    });
    await manager.hasUserAuth();
    expect(await manager.getUserToken()).toBe("at-1");
    expect(rotations).toEqual(["rotated-refresh"]);

    // Callback persisted via the same 0600 write path, preserving metadata.
    const record = await readAuthFile(authFile);
    expect(record?.refreshToken).toBe("rotated-refresh");
    expect(record?.username).toBe("alice");
    expect(record?.scope).toBe("identity read");
    expect((await fsp.stat(authFile)).mode & 0o777).toBe(0o600);

    // Force the proactive refresh window and assert the next request uses it.
    now = 56 * 60 * 1000;
    expect(await manager.getUserToken()).toBe("at-2");
    expect(
      mock.calls.filter((call) => call.url.includes("access_token"))[1]?.body,
    ).toContain("refresh_token=rotated-refresh");
    expect(rotations).toEqual(["rotated-refresh"]); // no rotation on the second grant
  });

  it("uses the rotated token on the next refresh even when seeded from env", async () => {
    let minted = 0;
    const mock = createMockHttp([
      {
        method: "POST",
        match: TOKEN_URL_SUBSTRING,
        respond: () => {
          minted += 1;
          return {
            status: 200,
            body: tokenResponseFixture({
              access_token: `at-${minted}`,
              refresh_token: minted === 1 ? "rotated-env-refresh" : undefined,
            }),
          };
        },
      },
    ]);
    const manager = new TokenManager({
      clientId: "id",
      clientSecret: "secret",
      userAgent: "a",
      refreshToken: "env-refresh",
      authFilePath: authFile,
      fetchImpl: mock.fetchImpl,
    });
    await manager.getUserToken();
    await manager.refreshUserToken();
    const bodies = mock.calls
      .filter((call) => call.url.includes("access_token"))
      .map((call) => call.body);
    expect(bodies[1]).toContain("refresh_token=rotated-env-refresh");
  });

  it("does not invoke the callback when the token is unchanged", async () => {
    await seedAuthFile();
    const mock = createMockHttp([
      {
        method: "POST",
        match: TOKEN_URL_SUBSTRING,
        respond: () => ({ status: 200, body: tokenResponseFixture() }),
      },
    ]);
    const onTokenRotated = vi.fn();
    const manager = new TokenManager({
      clientId: "id",
      clientSecret: "secret",
      userAgent: "a",
      authFilePath: authFile,
      fetchImpl: mock.fetchImpl,
      onTokenRotated,
    });
    await manager.hasUserAuth();
    await manager.getUserToken();
    expect(onTokenRotated).not.toHaveBeenCalled();
    expect((await readAuthFile(authFile))?.refreshToken).toBe("old-refresh");
  });

  it("awaits the callback before returning the cached token", async () => {
    await seedAuthFile();
    const mock = createMockHttp([
      {
        method: "POST",
        match: TOKEN_URL_SUBSTRING,
        respond: () => ({
          status: 200,
          body: tokenResponseFixture({ refresh_token: "rotated-refresh" }),
        }),
      },
    ]);
    const order: string[] = [];
    const manager = new TokenManager({
      clientId: "id",
      clientSecret: "secret",
      userAgent: "a",
      authFilePath: authFile,
      fetchImpl: mock.fetchImpl,
      onTokenRotated: async () => {
        order.push("callback-start");
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        order.push("callback-end");
      },
    });
    await manager.hasUserAuth();
    await manager.getUserToken();
    order.push("returned");
    expect(order).toEqual(["callback-start", "callback-end", "returned"]);
  });

  it("invokes the callback once for concurrent refreshes (single-flight)", async () => {
    await seedAuthFile();
    const mock = createMockHttp([
      {
        method: "POST",
        match: TOKEN_URL_SUBSTRING,
        respond: () => ({
          status: 200,
          body: tokenResponseFixture({ refresh_token: "rotated-refresh" }),
        }),
      },
    ]);
    const onTokenRotated = vi.fn();
    const manager = new TokenManager({
      clientId: "id",
      clientSecret: "secret",
      userAgent: "a",
      authFilePath: authFile,
      fetchImpl: mock.fetchImpl,
      onTokenRotated,
    });
    await manager.hasUserAuth();
    await Promise.all([manager.getUserToken(), manager.getUserToken(), manager.getUserToken()]);
    expect(onTokenRotated).toHaveBeenCalledTimes(1);
    expect(mock.calls.filter((call) => call.url.includes("access_token"))).toHaveLength(1);
  });

  it("buildDependencies wires persistence back to the 0600 auth file", async () => {
    await seedAuthFile();
    const mock = createMockHttp([
      {
        method: "POST",
        match: TOKEN_URL_SUBSTRING,
        respond: () => ({
          status: 200,
          body: tokenResponseFixture({ refresh_token: "rotated-by-server" }),
        }),
      },
    ]);
    const config = loadConfig(
      {
        REDDIT_CLIENT_ID: "id",
        REDDIT_CLIENT_SECRET: "secret",
        REDDIT_SAFEGUARD_FILE: path.join(dir, "safeguards.json"),
      },
      { authFilePath: authFile, auditLogPath: path.join(dir, "audit.jsonl") },
    );
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as Logger;
    const deps = await buildDependencies({ config, logger, fetchImpl: mock.fetchImpl });
    await deps.tokenManager.getUserToken();
    const record = await readAuthFile(authFile);
    expect(record?.refreshToken).toBe("rotated-by-server");
    expect((await fsp.stat(authFile)).mode & 0o777).toBe(0o600);
  });

  it("persistRotatedRefreshToken keeps metadata and never changes the mode", async () => {
    await seedAuthFile();
    await persistRotatedRefreshToken(authFile, "another-rotation");
    const record = await readAuthFile(authFile);
    expect(record?.refreshToken).toBe("another-rotation");
    expect(record?.username).toBe("alice");
    expect(record?.createdAt).toBe("t0");
    expect((await fsp.stat(authFile)).mode & 0o777).toBe(0o600);
  });
});
