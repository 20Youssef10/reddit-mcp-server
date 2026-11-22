import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdirSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TokenManager, readAuthFile, writeAuthFile, deleteAuthFile } from "../../src/reddit/auth.js";
import type { RedditError } from "../../src/reddit/errors.js";
import { createMockHttp, TOKEN_URL_SUBSTRING } from "../fixtures/mock-http.js";
import { tokenResponseFixture } from "../fixtures/reddit.js";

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
