import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../src/config/index.js";
import { RedditError } from "../../src/reddit/errors.js";
import {
  REDDIT_ME_URL,
  InMemoryOnboardingStateStore,
  completeForPrincipal,
  isOnboardingPath,
  onboardingCallback,
  onboardingStart,
  startForPrincipal,
  type OnboardingDeps,
} from "../../src/auth/onboarding.js";
import { principalFromClaims, type Principal } from "../../src/auth/principal.js";

const NOW = 1_800_000_000_000;
const REDIRECT_URI = "https://mcp.example.com/oauth/callback";
const SECRET = "NEVER-EMIT-THIS-SECRET";

const config = {
  clientId: "reddit-client-id",
  clientSecret: SECRET,
  userAgent: "test-agent",
  publicUrl: "https://mcp.example.com/mcp",
  tokenKey: "01234567890123456789012345678901",
  gates: { write: true, interactions: false, messages: false, mod: false },
} as AppConfig;

const principalA: Principal = principalFromClaims({ issuer: "https://as.example.com", subject: "user-a" });
const principalB: Principal = principalFromClaims({ issuer: "https://as.example.com", subject: "user-b" });

interface Harness {
  deps: OnboardingDeps & { fetchImpl: ReturnType<typeof vi.fn> };
  links: Array<{ principalId: string; tokens: Record<string, unknown> }>;
  relinks: string[];
}

function harness(exchangeImpl?: (code: string, redirectUri: string) => Promise<unknown>): Harness {
  const links: Harness["links"] = [];
  const relinks: string[] = [];
  const tokenStore = {
    link: vi.fn(async (principalId: string, tokens: Record<string, unknown>) => {
      links.push({ principalId, tokens });
      return { linkedAt: "2026-01-01T00:00:00.000Z" };
    }),
    markNeedsRelink: vi.fn(async (principalId: string) => {
      relinks.push(principalId);
      return undefined;
    }),
  };
  const tokenManager = {
    exchangeAuthorizationCode: vi.fn(async (code: string, redirectUri: string) => {
      if (exchangeImpl) return (await exchangeImpl(code, redirectUri)) as never;
      return { refreshToken: "refresh-abc", accessToken: "access-abc", scope: "identity read" };
    }),
  };
  return {
    links,
    relinks,
    deps: {
      config,
      stateKey: Buffer.alloc(32, 7),
      stateStore: new InMemoryOnboardingStateStore(),
      now: () => NOW,
      rng: (size: number) => Buffer.alloc(size, 3),
      fetchImpl: vi.fn(async (url: string) => {
        if (url !== REDDIT_ME_URL) throw new Error("unexpected fetch");
        return Response.json({ name: "redditor1" });
      }),
      tokenStore,
      tokenManager,
    },
  };
}

describe("onboarding start", () => {
  it("creates a short-lived state bound to the principal with an exact redirect and no PKCE", () => {
    const h = harness();
    const result = onboardingStart(principalA, config, {}, h.deps);
    const url = new URL(result.authorizationUrl);

    expect(url.origin + url.pathname).toBe("https://www.reddit.com/api/v1/authorize");
    expect(url.searchParams.get("client_id")).toBe("reddit-client-id");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe(result.state);
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(url.searchParams.get("duration")).toBe("permanent");
    expect(url.searchParams.get("scope")).toContain("submit");
    expect(url.searchParams.get("scope")).not.toContain("vote");
    expect(url.searchParams.has("code_challenge")).toBe(false);
    expect(url.searchParams.has("code_challenge_method")).toBe(false);
    expect(result.expiresAtMs - NOW).toBeLessThanOrEqual(5 * 60 * 1000);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("rejects a state for a different config redirect (exact-match binding)", async () => {
    const h = harness();
    const started = startForPrincipal(principalA, config, {}, h.deps);
    const otherConfig = { ...config, publicUrl: "https://other.example.com/mcp" };
    await expect(
      completeForPrincipal(started.state, "code-1", principalA, {}, { ...h.deps, config: otherConfig }),
    ).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  });
});

describe("onboarding callback", () => {
  it("redeems the code, resolves /api/v1/me and links ONLY the authenticated principal", async () => {
    const h = harness();
    const started = onboardingStart(principalA, config, {}, h.deps);
    const result = await onboardingCallback(started.state, "code-1", principalA, {}, h.deps);

    expect(result.ok).toBe(true);
    expect(result.redditUsername).toBe("redditor1");
    expect(result.principal.id).toBe(principalA.id);
    expect(h.links).toHaveLength(1);
    expect(h.links[0]?.principalId).toBe(principalA.id);
    expect(h.links[0]?.tokens).toMatchObject({
      refreshToken: "refresh-abc",
      redditUsername: "redditor1",
      grantedScopes: ["identity", "read"],
    });
    expect(h.deps.tokenManager?.exchangeAuthorizationCode).toHaveBeenCalledWith("code-1", REDIRECT_URI);
    expect(h.deps.fetchImpl).toHaveBeenCalledWith(
      REDDIT_ME_URL,
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer access-abc" }) }),
    );
    // No secret material is surfaced in the result.
    expect(JSON.stringify(result)).not.toContain("refresh-abc");
    expect(JSON.stringify(result)).not.toContain("access-abc");
  });

  it("rejects a tampered state with actionable AUTH_REQUIRED", async () => {
    const h = harness();
    const started = onboardingStart(principalA, config, {}, h.deps);
    const body = started.state.split(".")[0] ?? "";
    const tampered = `${body.slice(0, 4)}${body[4] === "A" ? "B" : "A"}${body.slice(5)}.${started.state.split(".")[1]}`;
    await expect(onboardingCallback(tampered, "code-1", principalA, {}, h.deps)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      hint: expect.any(String),
    });
    expect(h.links).toHaveLength(0);
  });

  it("rejects an expired state", async () => {
    const h = harness();
    const started = onboardingStart(principalA, config, {}, h.deps);
    await expect(
      onboardingCallback(started.state, "code-1", principalA, {}, {
        ...h.deps,
        now: () => NOW + 6 * 60 * 1000,
      }),
    ).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    expect(h.links).toHaveLength(0);
  });

  it("rejects a replayed state (single-use)", async () => {
    const h = harness();
    const started = onboardingStart(principalA, config, {}, h.deps);
    await onboardingCallback(started.state, "code-1", principalA, {}, h.deps);
    await expect(onboardingCallback(started.state, "code-2", principalA, {}, h.deps)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    expect(h.deps.tokenManager?.exchangeAuthorizationCode).toHaveBeenCalledTimes(1);
    expect(h.links).toHaveLength(1);
  });

  it("does not let a second principal consume the first principal's state or overwrite its link", async () => {
    const h = harness();
    const started = onboardingStart(principalA, config, {}, h.deps);
    await expect(onboardingCallback(started.state, "code-1", principalB, {}, h.deps)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    expect(h.links).toHaveLength(0);

    // The rightful principal can still complete its own flow afterwards.
    await onboardingCallback(started.state, "code-1", principalA, {}, h.deps);
    expect(h.links).toHaveLength(1);
    expect(h.links[0]?.principalId).toBe(principalA.id);
  });

  it("marks needsRelink and surfaces AUTH_REQUIRED on invalid_grant", async () => {
    const h = harness(async () => {
      throw new RedditError({
        code: "AUTH_FAILED",
        status: 400,
        message: "The stored refresh token was rejected (expired or revoked): invalid_grant",
      });
    });
    const started = onboardingStart(principalA, config, {}, h.deps);
    let error: unknown;
    try {
      await onboardingCallback(started.state, "code-1", principalA, {}, h.deps);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RedditError);
    expect((error as RedditError).code).toBe("AUTH_REQUIRED");
    expect((error as RedditError).hint).toMatch(/onboarding|fresh|approve/i);
    expect(h.relinks).toEqual([principalA.id]);
    expect(h.links).toHaveLength(0);
    expect((error as Error).message).not.toContain("code-1");
    expect((error as Error).message).not.toContain(started.state);
  });

  it("rejects invalid callback input and Reddit identity failures without leaking secrets", async () => {
    const h = harness();
    const started = onboardingStart(principalA, config, {}, h.deps);
    await expect(onboardingCallback(started.state, "bad code", principalA, {}, h.deps)).rejects.toMatchObject({
      code: "VALIDATION",
    });

    const failing = harness();
    failing.deps.fetchImpl.mockResolvedValueOnce(new Response("nope", { status: 401 }));
    const started2 = onboardingStart(principalA, config, {}, failing.deps);
    await expect(onboardingCallback(started2.state, "code-1", principalA, {}, failing.deps)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    expect(failing.links).toHaveLength(0);
  });
});

describe("onboarding route helper", () => {
  it("recognises both start and callback paths", () => {
    expect(isOnboardingPath("/oauth/start")).toBe(true);
    expect(isOnboardingPath("/oauth/callback?state=x&code=y")).toBe(true);
    expect(isOnboardingPath("/mcp")).toBe(false);
  });
});
