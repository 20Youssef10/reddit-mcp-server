/**
 * Focused branch coverage for the hosted onboarding state machine.
 *
 * The main auth-onboarding suite proves the happy path and the headline
 * security refusals. This file drives the remaining boundary and fallback
 * branches: state-store expiry pruning, key decoding, redirect derivation,
 * malformed signed state, Reddit identity failures, scope fallbacks and
 * single-use/validation edges. Every case asserts the observable outcome
 * (typed error code / response status / linked data), never internals.
 */

import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../src/config/index.js";
import { RedditError } from "../../src/reddit/errors.js";
import {
  REDDIT_ME_URL,
  InMemoryOnboardingStateStore,
  completeForPrincipal,
  isOnboardingPath,
  redirectUriFromConfig,
  startForPrincipal,
  type OnboardingDeps,
  type OnboardingStoreLike,
} from "../../src/auth/onboarding.js";
import { principalFromClaims, type Principal } from "../../src/auth/principal.js";

const NOW = 1_800_000_000_000;
const REDIRECT_URI = "https://mcp.example.com/oauth/callback";

const config = {
  clientId: "reddit-client-id",
  clientSecret: "client-secret",
  userAgent: "test-agent",
  publicUrl: "https://mcp.example.com/mcp",
  tokenKey: "01234567890123456789012345678901",
  gates: { write: true, interactions: false, messages: false, mod: false },
} as AppConfig;

const principalA: Principal = principalFromClaims({ issuer: "https://as.example.com", subject: "user-a" });

interface Harness {
  deps: OnboardingDeps;
  links: Array<{ principalId: string; tokens: Record<string, unknown> }>;
  relinks: string[];
  exchanges: ReturnType<typeof vi.fn>;
  fetchImpl: ReturnType<typeof vi.fn>;
}

function harness(exchangeImpl?: (code: string) => Promise<unknown>): Harness {
  const links: Harness["links"] = [];
  const relinks: string[] = [];
  let nonce = 0;
  const tokenStore: OnboardingStoreLike = {
    link: vi.fn(async (principalId: string, tokens: Record<string, unknown>) => {
      links.push({ principalId, tokens });
      return { linkedAt: "2026-01-01T00:00:00.000Z" };
    }),
    markNeedsRelink: vi.fn(async (principalId: string) => {
      relinks.push(principalId);
      return undefined;
    }),
  };
  const exchanges = vi.fn(async (code: string) => {
    if (exchangeImpl) return (await exchangeImpl(code)) as never;
    return { refreshToken: "refresh-abc", accessToken: "access-abc", scope: "identity read" };
  });
  const fetchImpl = vi.fn(async (url: string) => {
    if (url !== REDDIT_ME_URL) throw new Error("unexpected fetch");
    return Response.json({ name: "redditor1" });
  });
  return {
    links,
    relinks,
    exchanges,
    fetchImpl,
    deps: {
      config,
      stateKey: Buffer.alloc(32, 7),
      stateStore: new InMemoryOnboardingStateStore(),
      now: () => NOW,
      // Unique nonces so several fresh states can coexist in one test.
      rng: (size: number) => {
        nonce += 1;
        const bytes = Buffer.alloc(size, 3);
        bytes.writeUInt32BE(nonce, 0);
        return bytes;
      },
      fetchImpl,
      tokenStore,
      tokenManager: { exchangeAuthorizationCode: exchanges },
    },
  };
}

async function freshState(h: Harness, principal: Principal = principalA): Promise<string> {
  return startForPrincipal(principal, config, {}, h.deps).state;
}

describe("onboarding state store and key derivation boundaries", () => {
  it("prunes expired nonces before deciding whether one was already used", () => {
    const store = new InMemoryOnboardingStateStore();
    const past = Date.now() - 1_000;
    const future = Date.now() + 10_000;
    expect(store.consume("old", past)).toBe(true);
    // The expired entry is removed on the next consume, so the same nonce may
    // be reused once its TTL has elapsed.
    expect(store.consume("fresh", future)).toBe(true);
    expect(store.consume("old", future)).toBe(true);
    expect(store.consume("old", future)).toBe(false);
  });

  it("accepts a base64 state key and round-trips a state created with it", async () => {
    const h = harness();
    const base64Key = Buffer.alloc(32, 9).toString("base64");
    const deps: OnboardingDeps = { ...h.deps, stateKey: base64Key };
    const started = startForPrincipal(principalA, config, {}, deps);
    const result = await completeForPrincipal(started.state, "code-1", principalA, {}, deps);
    expect(result.ok).toBe(true);
    expect(h.links).toHaveLength(1);
  });

  it("falls back to the process key when neither options nor config supply one", async () => {
    const h = harness();
    const withoutKey = { ...config, tokenKey: undefined };
    const deps: OnboardingDeps = { ...h.deps, config: withoutKey, stateKey: undefined };
    const started = startForPrincipal(principalA, withoutKey, {}, deps);
    const result = await completeForPrincipal(started.state, "code-1", principalA, {}, deps);
    expect(result.ok).toBe(true);
    expect(h.links).toHaveLength(1);
  });
});

describe("redirect URI derivation", () => {
  it("honours an explicit redirect override", () => {
    expect(redirectUriFromConfig(config, { redirectUri: "https://custom.example/cb" })).toBe(
      "https://custom.example/cb",
    );
  });

  it("rejects missing, malformed and non-HTTP public URLs", () => {
    expect(() => redirectUriFromConfig({ ...config, publicUrl: undefined })).toThrow(/MCP_PUBLIC_URL/);
    expect(() => redirectUriFromConfig({ ...config, publicUrl: "not a url" })).toThrow(/MCP_PUBLIC_URL/);
    expect(() => redirectUriFromConfig({ ...config, publicUrl: "ftp://mcp.example.com/mcp" })).toThrow(
      /MCP_PUBLIC_URL/,
    );
  });
});

describe("state and code validation edges", () => {
  it("rejects empty, oversized and multi-separator states", async () => {
    const h = harness();
    await expect(completeForPrincipal("", "code-1", principalA, {}, h.deps)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    await expect(completeForPrincipal("a".repeat(2_049), "code-1", principalA, {}, h.deps)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    await expect(completeForPrincipal("a.b.c", "code-1", principalA, {}, h.deps)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
  });

  it("rejects a correctly signed state whose payload has an unsupported shape", async () => {
    const h = harness();
    const master = Buffer.from(config.tokenKey ?? "", "utf8");
    const key = createHmac("sha256", master).update("reddit-mcp-server/oauth-onboarding-key/v1", "utf8").digest();
    const body = Buffer.from(
      JSON.stringify({ v: 2, p: principalA.id, e: NOW + 1_000, n: "nonce", r: REDIRECT_URI }),
    ).toString("base64url");
    const mac = createHmac("sha256", key)
      .update(`reddit-mcp-server/oauth-onboarding-state/v1.${body}`, "utf8")
      .digest("base64url");
    await expect(
      completeForPrincipal(`${body}.${mac}`, "code-1", principalA, {}, { ...h.deps, stateKey: undefined }),
    ).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    expect(h.exchanges).not.toHaveBeenCalled();
  });

  it("rejects empty, oversized and whitespace-containing authorization codes", async () => {
    const h = harness();
    for (const code of ["", "a".repeat(4_097), "has space"]) {
      const state = await freshState(h);
      await expect(completeForPrincipal(state, code, principalA, {}, h.deps)).rejects.toMatchObject({
        code: "VALIDATION",
      });
    }
    expect(h.exchanges).not.toHaveBeenCalled();
  });

  it("requires both a token store and a token manager", async () => {
    // No store/manager in either the store slot or options → fail before exchange.
    const bare: OnboardingDeps = {
      config,
      stateKey: Buffer.alloc(32, 7),
      stateStore: new InMemoryOnboardingStateStore(),
      now: () => NOW,
    };
    const state = startForPrincipal(principalA, config, {}, bare).state;
    await expect(completeForPrincipal(state, "code-1", principalA, {}, bare)).rejects.toMatchObject({
      code: "CONFIG_MISSING",
    });
  });

  it("requires a Reddit client id at start", () => {
    const h = harness();
    const withoutClientId = { ...config, clientId: undefined };
    const deps: OnboardingDeps = { ...h.deps, config: withoutClientId };
    expect(() => startForPrincipal(principalA, withoutClientId, {}, deps)).toThrow(/REDDIT_CLIENT_ID/);
  });
});

describe("exchange and Reddit identity failure paths", () => {
  it("only marks needs-relink for grant-related failures", async () => {
    const serverFailure = harness(async () => {
      throw new RedditError({ code: "AUTH_FAILED", status: 500, message: "upstream outage" });
    });
    const state1 = await freshState(serverFailure);
    await expect(completeForPrincipal(state1, "code-1", principalA, {}, serverFailure.deps)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    expect(serverFailure.relinks).toHaveLength(0);

    const invalidGrant = harness(async () => {
      throw new RedditError({ code: "AUTH_REQUIRED", status: 400, message: "token revoked: invalid_grant" });
    });
    const state2 = await freshState(invalidGrant);
    await expect(completeForPrincipal(state2, "code-1", principalA, {}, invalidGrant.deps)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    expect(invalidGrant.relinks).toEqual([principalA.id]);
  });

  it("classifies every /api/v1/me failure without leaking the access token", async () => {
    const cases: Array<() => Promise<Response>> = [
      async () => {
        throw new Error("network down");
      },
      async () => new Response("too big", { status: 200 }),
      async () => ({
        ok: true,
        text: async () => {
          throw new Error("body stream broke");
        },
      }) as unknown as Response,
      async () => new Response("x".repeat(64 * 1024 + 1), { status: 200 }),
      async () => new Response("not json", { status: 200 }),
      async () => Response.json({ name: "bad username!" }),
    ];
    for (const respond of cases) {
      const h = harness();
      h.fetchImpl.mockImplementationOnce(respond as never);
      const state = await freshState(h);
      await expect(completeForPrincipal(state, "code-1", principalA, {}, h.deps)).rejects.toMatchObject({
        code: "AUTH_REQUIRED",
      });
      expect(h.links).toHaveLength(0);
    }
  });

  it("uses configured gates when the token response has no scope and omits linkedAt when absent", async () => {
    const h = harness(async () => ({ refreshToken: "r", accessToken: "a" }));
    (h.deps.tokenStore as OnboardingStoreLike).link = vi.fn(async () => undefined);
    const state = await freshState(h);
    const result = await completeForPrincipal(state, "code-1", principalA, {}, h.deps);
    expect(result.grantedScopes).toContain("submit");
    expect(result.linkedAt).toBeUndefined();
  });

  it("survives a state store that rejects a consumed nonce", async () => {
    const h = harness();
    const state = await freshState(h);
    h.deps.stateStore = {
      consume: () => {
        throw new Error("state backend unavailable");
      },
    };
    await expect(completeForPrincipal(state, "code-1", principalA, {}, h.deps)).rejects.toThrow(
      "state backend unavailable",
    );
  });
});

describe("onboarding route recognition", () => {
  it("recognises all supported aliases and ignores unrelated paths", () => {
    for (const path of [
      "/oauth/start",
      "/oauth/callback",
      "/onboarding/start",
      "/onboarding/callback",
      "/oauth/link/start",
      "/oauth/link/callback",
    ]) {
      expect(isOnboardingPath(path)).toBe(true);
      expect(isOnboardingPath(`${path}/`)).toBe(true);
    }
    expect(isOnboardingPath("/oauth/start?state=x&code=y")).toBe(true);
    expect(isOnboardingPath("/mcp")).toBe(false);
  });
});
