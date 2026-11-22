/**
 * Stage 6 S5 — multi-user cache isolation.
 *
 * User-scoped entries are keyed `<principalId>:user:<auth>:<url>` so two
 * principals can never share a cached body even with identical URLs/args.
 * App entries stay in the shared `app:` namespace. Stdio (no principal) keeps
 * the legacy `user:` prefix.
 */

import { describe, expect, it } from "vitest";
import { principalId } from "../../src/auth/principal.js";
import { runWithContext } from "../../src/util/request-context.js";
import {
  ResponseCache,
  appCacheKey,
  isUserScopedKey,
  userCacheKey,
} from "../../src/services/cache.js";
import { loadConfig } from "../../src/config/index.js";
import { RestClient } from "../../src/reddit/rest-client.js";
import { TokenManager } from "../../src/reddit/auth.js";
import { RateLimiter } from "../../src/reddit/rate-limit.js";
import { createMockHttp, TOKEN_URL_SUBSTRING, type MockRoute } from "../fixtures/mock-http.js";
import { tokenResponseFixture } from "../fixtures/reddit.js";

const A = principalId("https://issuer.example", "alice");
const B = principalId("https://issuer.example", "bob");

describe("namespace-aware cache keys", () => {
  it("formats principal / legacy / app keys exactly as specified", () => {
    expect(userCacheKey(A, "user", "https://x/inbox")).toBe(`${A}:user:user:https://x/inbox`);
    expect(userCacheKey(undefined, "user", "https://x/inbox")).toBe("user:user:https://x/inbox");
    expect(appCacheKey("app", "https://x/hot")).toBe("app:app:https://x/hot");
  });

  it("classifies user-scoped keys (legacy and principal) but never app keys", () => {
    expect(isUserScopedKey("user:user:https://x/inbox")).toBe(true);
    expect(isUserScopedKey(`${A}:user:user:https://x/inbox`)).toBe(true);
    expect(isUserScopedKey("app:app:https://x/hot")).toBe(false);
  });

  it("invalidateUserScoped(id) deletes only that principal's namespace", () => {
    const cache = new ResponseCache(loadConfig({}).cache, () => 0);
    cache.set("user", userCacheKey(A, "user", "/me"), { who: "A" });
    cache.set("user", userCacheKey(B, "user", "/me"), { who: "B" });
    cache.set("listing", appCacheKey("app", "/hot"), { app: true });
    cache.invalidateUserScoped(A);
    expect(cache.get("user", userCacheKey(A, "user", "/me"))).toBeUndefined();
    expect(cache.get("user", userCacheKey(B, "user", "/me"))).toEqual({ who: "B" });
    expect(cache.get("listing", appCacheKey("app", "/hot"))).toEqual({ app: true });
  });

  it("invalidateUserScoped() with no arg drops all user namespaces, keeps app", () => {
    const cache = new ResponseCache(loadConfig({}).cache, () => 0);
    cache.set("user", userCacheKey(A, "user", "/me"), 1);
    cache.set("user", userCacheKey(B, "user", "/saved"), 2);
    cache.set("user", userCacheKey(undefined, "user", "/inbox"), 3);
    cache.set("listing", appCacheKey("app", "/hot"), 4);
    cache.invalidateUserScoped();
    expect(cache.get("user", userCacheKey(A, "user", "/me"))).toBeUndefined();
    expect(cache.get("user", userCacheKey(B, "user", "/saved"))).toBeUndefined();
    expect(cache.get("user", userCacheKey(undefined, "user", "/inbox"))).toBeUndefined();
    expect(cache.get("listing", appCacheKey("app", "/hot"))).toBe(4);
  });
});

describe("RestClient cross-principle isolation", () => {
  function makeClient(routes: MockRoute[]) {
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
    return { client, mock };
  }

  for (const path of ["/api/v1/me", "/api/v1/me/saved", "/api/v1/inbox"]) {
    it(`colliding ${path} URLs never serve principal B's body to principal A`, async () => {
      let hits = 0;
      const { client, mock } = makeClient([
        {
          method: "GET",
          match: path,
          respond: () => {
            hits += 1;
            return { status: 200, body: { hit: hits } };
          },
        },
      ]);
      const call = (id: string) =>
        runWithContext({ scope: { requiredScopes: [] }, principal: { id, issuer: "https://issuer.example", subject: "x" } },
          () => client.getJson<{ hit: number }>({ path, auth: "user", cacheClass: "user" }));

      const a1 = await call(A); // fetch #1, cached under A
      const b1 = await call(B); // must NOT reuse A's entry -> fetch #2
      const a2 = await call(A); // must reuse A's entry (no fetch)
      expect(a1.hit).toBe(1);
      expect(b1.hit).toBe(2);
      expect(a2).toEqual(a1);
      expect(hits).toBe(2);
      expect(mock.calls.filter((c) => c.url.includes(path))).toHaveLength(2);
    });
  }

  it("app-only GETs share one public namespace", async () => {
    let hits = 0;
    const { client } = makeClient([
      {
        method: "GET",
        match: "/r/test/about",
        respond: () => {
          hits += 1;
          return { status: 200, body: { hit: hits } };
        },
      },
    ]);
    const one = await client.getJson<{ hit: number }>({ path: "/r/test/about", auth: "app", cacheClass: "subredditInfo" });
    const two = await client.getJson<{ hit: number }>({ path: "/r/test/about", auth: "app", cacheClass: "subredditInfo" });
    expect(two).toEqual(one);
    expect(hits).toBe(1);
  });
});
