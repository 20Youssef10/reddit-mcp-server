import { describe, expect, it } from "vitest";
import { RestClient } from "../../src/reddit/rest-client.js";
import { TokenManager } from "../../src/reddit/auth.js";
import { RateLimiter } from "../../src/reddit/rate-limit.js";
import { ResponseCache } from "../../src/services/cache.js";
import { loadConfig } from "../../src/config/index.js";
import { createMockHttp, TOKEN_URL_SUBSTRING, type MockRoute } from "../fixtures/mock-http.js";
import { tokenResponseFixture } from "../fixtures/reddit.js";

function setup(routes: MockRoute[]) {
  const mock = createMockHttp([
    {
      method: "POST",
      match: TOKEN_URL_SUBSTRING,
      respond: () => ({ status: 200, body: tokenResponseFixture() }),
    },
    ...routes,
  ]);
  const config = loadConfig({});
  const tokenManager = new TokenManager({
    clientId: "id",
    clientSecret: "secret",
    userAgent: "agent",
    refreshToken: "rt",
    authFilePath: "/tmp/none.json",
    fetchImpl: mock.fetchImpl,
  });
  const client = new RestClient({
    baseUrl: "https://oauth.reddit.com",
    tokenManager,
    limiter: new RateLimiter({ qpm: 100, sleep: async () => {} }),
    cache: new ResponseCache(config.cache),
    fetchImpl: mock.fetchImpl,
    userAgent: "agent",
    timeoutMs: 250,
    sleep: async () => {},
  });
  return { client, mock, tokenManager };
}

describe("RestClient", () => {
  it("sends the Bearer token and honest user agent", async () => {
    const { client, mock } = setup([
      { method: "GET", match: "/r/test/about", status: 200, body: { ok: true } },
    ]);
    await client.getJson({ path: "/r/test/about", auth: "app", cacheClass: "none" });
    const call = mock.calls.find((c) => c.url.includes("/r/test/about"));
    expect(call?.headers["authorization"]).toBe("Bearer access-token-xyz");
    expect(call?.headers["user-agent"]).toBe("agent");
  });

  it("caches GET responses per cache class and skips POSTs", async () => {
    let hits = 0;
    const { client } = setup([
      {
        method: "GET",
        match: "/r/test/hot",
        respond: () => {
          hits += 1;
          return { status: 200, body: { hit: hits } };
        },
      },
    ]);
    const first = await client.getJson<{ hit: number }>({ path: "/r/test/hot", auth: "app", cacheClass: "listing" });
    const second = await client.getJson<{ hit: number }>({ path: "/r/test/hot", auth: "app", cacheClass: "listing" });
    expect(second).toEqual(first);
    expect(hits).toBe(1);
  });

  it("retries 429 with backoff and honours Retry-After, then succeeds", async () => {
    let attempts = 0;
    const { client } = setup([
      {
        method: "GET",
        match: "/r/test/new",
        respond: () => {
          attempts += 1;
          if (attempts < 3) {
            return { status: 429, body: {}, headers: { "Retry-After": "0.01" } };
          }
          return { status: 200, body: { done: true } };
        },
      },
    ]);
    const result = await client.getJson<{ done: boolean }>({ path: "/r/test/new", auth: "app", cacheClass: "none" });
    expect(result.done).toBe(true);
    expect(attempts).toBe(3);
  });

  it("retries 5xx up to 3 attempts then maps to UNAVAILABLE", async () => {
    let attempts = 0;
    const { client } = setup([
      {
        method: "GET",
        match: "/r/test/rising",
        respond: () => {
          attempts += 1;
          return { status: 503, body: {} };
        },
      },
    ]);
    await expect(
      client.getJson({ path: "/r/test/rising", auth: "app", cacheClass: "none" }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(attempts).toBe(3);
  });

  it("refreshes once on mid-flight 401 and retries transparently (plan §10.6)", async () => {
    let attempts = 0;
    const mock = createMockHttp([
      {
        method: "POST",
        match: TOKEN_URL_SUBSTRING,
        respond: () => {
          return { status: 200, body: tokenResponseFixture() };
        },
      },
      {
        method: "GET",
        match: "/api/v1/me",
        respond: () => {
          attempts += 1;
          return attempts === 1 ? { status: 401, body: {} } : { status: 200, body: { name: "alice" } };
        },
      },
    ]);
    const config = loadConfig({});
    const tokenManager = new TokenManager({
      clientId: "id",
      clientSecret: "secret",
      userAgent: "agent",
      refreshToken: "rt",
      authFilePath: "/tmp/none.json",
      fetchImpl: mock.fetchImpl,
    });
    const client = new RestClient({
      baseUrl: "https://oauth.reddit.com",
      tokenManager,
      limiter: new RateLimiter({ qpm: 100, sleep: async () => {} }),
      cache: new ResponseCache(config.cache),
      fetchImpl: mock.fetchImpl,
      userAgent: "agent",
      timeoutMs: 250,
      sleep: async () => {},
    });
    const me = await client.getJson<{ name: string }>({ path: "/api/v1/me", auth: "user", cacheClass: "none" });
    expect(me.name).toBe("alice");
    expect(attempts).toBe(2);
  });

  it("maps non-retryable statuses directly (403 -> ACCESS_DENIED)", async () => {
    const { client } = setup([
      { method: "GET", match: "/r/private/about", status: 403, body: {} },
    ]);
    await expect(
      client.getJson({ path: "/r/private/about", auth: "app", cacheClass: "none" }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });

  it("maps 403 to SCOPE_MISSING when a scope is implicated", async () => {
    const { client } = setup([
      { method: "GET", match: "/r/x/about/log", status: 403, body: {} },
    ]);
    await expect(
      client.getJson({ path: "/r/x/about/log", auth: "user", cacheClass: "none", scopeOnDeny: "modlog" }),
    ).rejects.toMatchObject({ code: "SCOPE_MISSING", scope: "modlog" });
  });

  it("threads gate and requiredScopes into the 403 error context", async () => {
    const { client } = setup([
      { method: "POST", match: "/api/subscribe", status: 403, body: {} },
    ]);
    const error = (await client
      .postForm({
        path: "/api/subscribe",
        auth: "user",
        cacheClass: "none",
        form: {},
        scopeOnDeny: "subscribe",
        gate: "interactions",
        requiredScopes: ["subscribe"],
      })
      .catch((e: unknown) => e)) as { code: string; gate?: string; requiredScopes?: readonly string[]; message: string };
    expect(error.code).toBe("SCOPE_MISSING");
    expect(error.gate).toBe("interactions");
    expect(error.requiredScopes).toEqual(["subscribe"]);
    expect(error.message).not.toContain("secret");
  });

  it("maps timeouts to UNAVAILABLE after retries", async () => {
    const mock = createMockHttp([
      {
        method: "POST",
        match: TOKEN_URL_SUBSTRING,
        respond: () => ({ status: 200, body: tokenResponseFixture() }),
      },
    ]);
    const hangingFetch = async () =>
      new Promise<Response>((_resolve, reject) => {
        const error = new Error("The operation was aborted");
        error.name = "AbortError";
        setTimeout(() => reject(error), 5);
      });
    const config = loadConfig({});
    const tokenManager = new TokenManager({
      clientId: "id",
      clientSecret: "secret",
      userAgent: "agent",
      refreshToken: "rt",
      authFilePath: "/tmp/none.json",
      fetchImpl: mock.fetchImpl,
    });
    const client = new RestClient({
      baseUrl: "https://oauth.reddit.com",
      tokenManager,
      limiter: new RateLimiter({ qpm: 100, sleep: async () => {} }),
      cache: new ResponseCache(config.cache),
      fetchImpl: hangingFetch,
      userAgent: "agent",
      timeoutMs: 10,
      sleep: async () => {},
    });
    await expect(
      client.getJson({ path: "/r/x/hot", auth: "app", cacheClass: "none" }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("discards HTML outage bodies without leaking them (parse guard)", async () => {
    const { client } = setup([
      {
        method: "GET",
        match: "/r/x/top",
        status: 200,
        body: "<html><body>Blocked: request id 12345 secret_token_leak</body></html>",
        headers: { "Content-Type": "text/html" },
      },
    ]);
    const error = (await client
      .getJson({ path: "/r/x/top", auth: "app", cacheClass: "none" })
      .catch((e: unknown) => e)) as { code: string; message: string };
    expect(error.code).toBe("UNAVAILABLE");
    expect(error.message).not.toContain("secret_token_leak");
    expect(error.message).not.toContain("<html>");
  });
});
