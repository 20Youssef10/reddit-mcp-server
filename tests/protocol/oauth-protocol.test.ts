import { describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { AppConfig } from "../../src/config/index.js";
import { oauthMetadataResponseFor, prmResponse } from "../../src/auth/metadata.js";
import {
  onboardingCallback,
  onboardingStart,
  REDDIT_ME_URL,
} from "../../src/auth/onboarding.js";
import { principalFromAuthInfo, authenticateAuthorizationHeader } from "../../src/auth/verify.js";

const ISSUER = "https://as.example.com";
const AUDIENCE = "https://mcp.example.com/mcp";
const config = {
  clientId: "reddit-client-id",
  clientSecret: "TOP-SECRET-CLIENT-CREDENTIAL",
  userAgent: "protocol-test-agent",
  publicUrl: "https://mcp.example.com/mcp",
  oauthIssuer: ISSUER,
  oauthAudience: AUDIENCE,
  tokenKey: "01234567890123456789012345678901",
  tokenStoreDir: "/tmp/opencode/oauth-protocol-tokens",
  authFilePath: "/tmp/opencode/oauth-protocol-auth.json",
  gates: { write: false, interactions: false, messages: false, mod: false },
  devInsecureHttp: false,
} as AppConfig;

async function keyFixture() {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { modulusLength: 2048 });
  const jwk = await exportJWK(publicKey);
  jwk.kid = "proto-1";
  jwk.alg = "RS256";
  jwk.use = "sig";
  return { privateKey, jwks: { keys: [jwk] } };
}

async function bearer(privateKey: Awaited<ReturnType<typeof keyFixture>>["privateKey"]): Promise<string> {
  return new SignJWT({
    iss: ISSUER,
    sub: "user-proto",
    aud: AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + 600,
    scope: "identity read",
  })
    .setProtectedHeader({ alg: "RS256", kid: "proto-1" })
    .sign(privateKey);
}

describe("Stage 6 OAuth HTTP surface", () => {
  it("bearer token -> verified principal -> metadata PRM URL stays consistent", async () => {
    const keys = await keyFixture();
    const token = await bearer(keys.privateKey);
    const auth = await authenticateAuthorizationHeader(`Bearer ${token}`, config, { jwks: keys.jwks });
    const principal = principalFromAuthInfo(auth);
    expect(principal.id).toBe(`${ISSUER}|user-proto`);

    const prm = await prmResponse(config).json() as Record<string, unknown>;
    expect(prm.resource).toBe(config.publicUrl);
    expect(prm.authorization_servers).toEqual([ISSUER]);
    expect(auth.resourceMetadataUrl).toBe(
      "https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
    );
  });

  it("full onboarding flow via HTTP Request handlers succeeds with mocked JWKS + Reddit", async () => {
    const keys = await keyFixture();
    const token = await bearer(keys.privateKey);
    const headers = { Authorization: `Bearer ${token}` };
    const linked: Array<{ principalId: string; refreshToken: string }> = [];
    const deps = {
      stateKey: Buffer.alloc(32, 9),
      now: () => 1_800_000_000_000,
      rng: (size: number) => Buffer.alloc(size, 4),
      verifierOptions: { jwks: keys.jwks },
      tokenManager: {
        exchangeAuthorizationCode: vi.fn(async (code: string, redirectUri: string) => {
          expect(code).toBe("reddit-code-1");
          expect(redirectUri).toBe("https://mcp.example.com/oauth/callback");
          return { refreshToken: "refresh-secret", accessToken: "access-secret", scope: "identity read" };
        }),
      },
      tokenStore: {
        link: vi.fn(async (principalId: string, tokens: { refreshToken: string }) => {
          linked.push({ principalId, refreshToken: tokens.refreshToken });
          return { linkedAt: "2026-01-01T00:00:00.000Z" };
        }),
        markNeedsRelink: vi.fn(async () => undefined),
      },
      fetchImpl: vi.fn(async (url: string) => {
        expect(url).toBe(REDDIT_ME_URL);
        return Response.json({ name: "redditor1" });
      }),
    };

    const startResponse = await onboardingStart(
      new Request("https://mcp.example.com/oauth/start", { headers }),
      config,
      deps,
    );
    expect(startResponse.status).toBe(200);
    const startBody = (await startResponse.json()) as Record<string, unknown>;
    expect(startBody.redirect_uri).toBe("https://mcp.example.com/oauth/callback");
    expect(String(startBody.authorization_url)).toContain("www.reddit.com/api/v1/authorize");
    expect(String(startBody.authorization_url)).not.toContain("code_challenge");
    const state = String(startBody.state);
    const probe = await authenticateAuthorizationHeader(headers.Authorization, config, deps.verifierOptions);
    expect(probe.token).toBe(token);

    const callbackResponse = await onboardingCallback(
      new Request(
        `https://mcp.example.com/oauth/callback?state=${encodeURIComponent(state)}&code=reddit-code-1`,
        { headers },
      ),
      config,
      deps,
    );
    expect(callbackResponse.status, await callbackResponse.clone().text()).toBe(200);
    const callbackBody = await callbackResponse.text();
    expect(callbackBody).not.toContain("TOP-SECRET-CLIENT-CREDENTIAL");
    expect(callbackBody).not.toContain("refresh-secret");
    expect(callbackBody).not.toContain("access-secret");
    expect((JSON.parse(callbackBody) as Record<string, unknown>).reddit_username).toBe("redditor1");
    expect(linked).toEqual([{ principalId: `${ISSUER}|user-proto`, refreshToken: "refresh-secret" }]);
  });

  it("unauthenticated onboarding returns the SDK challenge, not a redirect", async () => {
    const response = await onboardingStart(
      new Request("https://mcp.example.com/oauth/start"),
      config,
      {},
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata");
    expect(await response.text()).not.toContain("TOP-SECRET-CLIENT-CREDENTIAL");
  });

  it("AS metadata response names only our configured issuer", async () => {
    const response = oauthMetadataResponseFor(config);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.issuer).toBe(ISSUER);
    expect(JSON.stringify(body)).not.toMatch(/reddit/i);
  });
});
