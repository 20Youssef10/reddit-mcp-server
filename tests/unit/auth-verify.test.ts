import { describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { OAuthError, OAuthErrorCode, verifyBearerToken } from "@modelcontextprotocol/server";
import {
  OAuthTokenVerifier,
  authenticateAuthorizationHeader,
  bearerAuthGate,
  bearerTokenFromHeader,
  createOAuthTokenVerifier,
  invalidTokenError,
  oauthChallengeResponse,
  principalFromAuthInfo,
  type VerifierConfig,
} from "../../src/auth/verify.js";

const ISSUER = "https://as.example.com";
const AUDIENCE = "https://mcp.example.com/mcp";
const PUBLIC_URL = "https://mcp.example.com/mcp";
const config: VerifierConfig = {
  oauthIssuer: ISSUER,
  oauthAudience: AUDIENCE,
  publicUrl: PUBLIC_URL,
};

interface KeyFixture {
  privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
  jwk: Awaited<ReturnType<typeof exportJWK>>;
  jwks: { keys: Awaited<ReturnType<typeof exportJWK>>[] };
}

async function makeKeys(kid = "k1"): Promise<KeyFixture> {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { modulusLength: 2048 });
  const jwk = await exportJWK(publicKey);
  jwk.kid = kid;
  jwk.alg = "RS256";
  jwk.use = "sig";
  return { privateKey, jwk, jwks: { keys: [jwk] } };
}

function baseClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    sub: "user-1",
    aud: AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + 600,
    scope: "identity read",
    client_id: "client-1",
    ...overrides,
  };
}

async function sign(
  privateKey: KeyFixture["privateKey"],
  claims: Record<string, unknown>,
  header: { alg: string; kid?: string } = { alg: "RS256", kid: "k1" },
): Promise<string> {
  return new SignJWT(claims).setProtectedHeader(header).sign(privateKey);
}

describe("OAuthTokenVerifier — valid tokens", () => {
  it("verifies a valid JWT and populates expiresAt, resource, scopes and extra.principal", async () => {
    const keys = await makeKeys();
    const token = await sign(keys.privateKey, baseClaims({
      reddit_username: "redditor1",
      reddit_scopes: ["identity", "read"],
      name: "Example User",
    }));
    const auth = await new OAuthTokenVerifier(config, { jwks: keys.jwks }).verifyAccessToken(token);

    expect(auth.token).toBe(token);
    expect(typeof auth.expiresAt).toBe("number");
    expect(auth.expiresAt).toBeGreaterThan(Date.now() / 1000);
    expect(auth.scopes).toEqual(["identity", "read"]);
    expect(auth.clientId).toBe("client-1");
    expect(auth.resource?.href).toBe(PUBLIC_URL);
    expect(auth.resourceMetadataUrl).toBe(
      "https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
    );
    const principal = principalFromAuthInfo(auth);
    expect(principal.id).toBe(`${ISSUER}|user-1`);
    expect(principal.redditUsername).toBe("redditor1");
  });

  it("accepts an aud array containing the configured audience", async () => {
    const keys = await makeKeys();
    const token = await sign(keys.privateKey, baseClaims({ aud: ["https://other.example.com", AUDIENCE] }));
    const auth = await new OAuthTokenVerifier(config, { jwks: keys.jwks }).verifyAccessToken(token);
    expect(auth.expiresAt).toBeTypeOf("number");
  });

  it("accepts ES256 from the pinned JWKS", async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "ec1";
    jwk.alg = "ES256";
    jwk.use = "sig";
    const token = await sign(privateKey, baseClaims(), { alg: "ES256", kid: "ec1" });
    const auth = await new OAuthTokenVerifier(config, {
      jwks: { keys: [jwk] },
    }).verifyAccessToken(token);
    expect(auth.clientId).toBe("client-1");
  });

  it("resolves discovery exactly once and reuses it for later verifications", async () => {
    const keys = await makeKeys();
    const fetchImpl = vi.fn(async (url: string): Promise<Response> => {
      if (url.includes("/.well-known/")) {
        return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` });
      }
      if (url === `${ISSUER}/jwks`) return Response.json(keys.jwks);
      return new Response("not found", { status: 404 });
    });
    const verifier = new OAuthTokenVerifier(config, { fetchImpl });
    await verifier.ready();
    const token = await sign(keys.privateKey, baseClaims());
    await verifier.verifyAccessToken(token);
    await verifier.verifyAccessToken(token);

    const discoveryCalls = fetchImpl.mock.calls.filter(([url]) => String(url).includes("/.well-known/"));
    expect(discoveryCalls).toHaveLength(1);
  });

  it("async factory waits for discovery before returning", async () => {
    const keys = await makeKeys();
    const fetchImpl = vi.fn(async (url: string): Promise<Response> => {
      if (url.includes("/.well-known/")) {
        return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` });
      }
      return Response.json(keys.jwks);
    });
    const verifier = await createOAuthTokenVerifier(config, { fetchImpl });
    const token = await sign(keys.privateKey, baseClaims());
    expect((await verifier.verifyAccessToken(token)).expiresAt).toBeTypeOf("number");
  });
});

describe("OAuthTokenVerifier — rejection paths", () => {
  async function expectInvalid(token: string, jwks: { keys: unknown[] }): Promise<void> {
    const verifier = new OAuthTokenVerifier(config, { jwks: jwks as never });
    await expect(verifier.verifyAccessToken(token)).rejects.toMatchObject({
      code: OAuthErrorCode.InvalidToken,
    });
  }

  it("rejects a wrong issuer", async () => {
    const keys = await makeKeys();
    await expectInvalid(await sign(keys.privateKey, baseClaims({ iss: "https://evil.example.com" })), keys.jwks);
  });

  it("rejects a token whose aud does not contain MCP_OAUTH_AUDIENCE", async () => {
    const keys = await makeKeys();
    await expectInvalid(
      await sign(keys.privateKey, baseClaims({ aud: "https://other-resource.example.com" })),
      keys.jwks,
    );
  });

  it("rejects expired and not-yet-valid tokens", async () => {
    const keys = await makeKeys();
    await expectInvalid(await sign(keys.privateKey, baseClaims({ exp: Math.floor(Date.now() / 1000) - 120 })), keys.jwks);
    await expectInvalid(await sign(keys.privateKey, baseClaims({ nbf: Math.floor(Date.now() / 1000) + 120 })), keys.jwks);
  });

  it("requires exp and sub", async () => {
    const keys = await makeKeys();
    const { exp: _exp, ...withoutExp } = baseClaims();
    await expectInvalid(await sign(keys.privateKey, withoutExp), keys.jwks);
    const { sub: _sub, ...withoutSub } = baseClaims();
    await expectInvalid(await sign(keys.privateKey, withoutSub), keys.jwks);
  });

  it("rejects an unknown kid", async () => {
    const keys = await makeKeys("k1");
    const other = await makeKeys("k2");
    await expectInvalid(await sign(keys.privateKey, baseClaims()), other.jwks);
  });

  it("rejects HS256 (algorithm confusion) and alg=none", async () => {
    const keys = await makeKeys();
    const hs = await new SignJWT(baseClaims())
      .setProtectedHeader({ alg: "HS256", kid: "k1" })
      .sign(new TextEncoder().encode("attacker-secret"));
    await expectInvalid(hs, keys.jwks);

    const header = Buffer.from(JSON.stringify({ alg: "none", kid: "k1" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify(baseClaims())).toString("base64url");
    await expectInvalid(`${header}.${payload}.`, keys.jwks);
  });

  it("rejects malformed tokens, empty tokens and oversized tokens", async () => {
    const keys = await makeKeys();
    await expectInvalid("not.a.jwt", keys.jwks);
    await expectInvalid("", keys.jwks);
    await expectInvalid("a".repeat(9_000), keys.jwks);
  });

  it("rejects a discovery document with a mismatched issuer and refuses unsafe JWKS URLs", async () => {
    const fetchImpl = vi.fn(async (url: string): Promise<Response> => {
      if (url.includes("/.well-known/")) {
        return Response.json({ issuer: "https://evil.example.com", jwks_uri: "https://evil.example.com/jwks" });
      }
      return new Response("not found", { status: 404 });
    });
    const verifier = new OAuthTokenVerifier(config, { fetchImpl });
    await expect(verifier.ready()).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });

    expect(() => new OAuthTokenVerifier(config, { jwksUrl: "http://169.254.169.254/latest/meta-data" })).toThrow();
  });
});

describe("Bearer header handling and SDK challenge", () => {
  it("parses only a single Bearer token and caps the header length", () => {
    expect(bearerTokenFromHeader("Bearer abc.def.ghi")).toBe("abc.def.ghi");
    expect(() => bearerTokenFromHeader("Basic abc")).toThrow();
    expect(() => bearerTokenFromHeader(null)).toThrow();
    expect(() => bearerTokenFromHeader(`Bearer ${"a".repeat(9_000)}`)).toThrow();
  });

  it("authenticateAuthorizationHeader returns AuthInfo or a typed invalid_token error", async () => {
    const keys = await makeKeys();
    const token = await sign(keys.privateKey, baseClaims());
    const auth = await authenticateAuthorizationHeader(`Bearer ${token}`, config, { jwks: keys.jwks });
    expect(auth.extra?.principal).toBeDefined();

    await expect(authenticateAuthorizationHeader("Bearer garbage", config, { jwks: keys.jwks }))
      .rejects.toMatchObject({ code: OAuthErrorCode.InvalidToken });
    await expect(authenticateAuthorizationHeader(null, config, { jwks: keys.jwks }))
      .rejects.toBeInstanceOf(OAuthError);
  });

  it("401 challenges carry the SDK header with resource_metadata and no token material", async () => {
    const response = oauthChallengeResponse(invalidTokenError(), config);
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain('resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"');
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ error: "invalid_token" });
    expect(body).not.toMatch(/eyJ|secret|refresh_token/i);
  });

  it("bearerAuthGate returns a 401 Response for invalid requests", async () => {
    const keys = await makeKeys();
    const gate = bearerAuthGate(config, { jwks: keys.jwks });
    const invalid = await gate(new Request("https://mcp.example.com/mcp", {
      headers: { Authorization: "Bearer bad.token" },
    }));
    expect(invalid).toBeInstanceOf(Response);
    expect((invalid as Response).status).toBe(401);
    expect((invalid as Response).headers.get("www-authenticate")).toContain("resource_metadata");

    const token = await sign(keys.privateKey, baseClaims());
    const ok = await gate(new Request("https://mcp.example.com/mcp", {
      headers: { Authorization: `Bearer ${token}` },
    }));
    expect(ok).not.toBeInstanceOf(Response);
  });

  it("rejects a verifier-reported resource that differs from expectedResource", async () => {
    // SDK contract check: verifyBearerToken refuses tokens reported for a
    // different RFC 8707 resource, even if a verifier returned valid AuthInfo.
    const verifier = {
      verifyAccessToken: async () => ({
        token: "opaque",
        clientId: "client-1",
        scopes: ["read"],
        expiresAt: Math.floor(Date.now() / 1000) + 60,
        resource: new URL("https://other-resource.example.com/mcp"),
      }),
    };
    await expect(
      verifyBearerToken("Bearer opaque", {
        verifier,
        expectedResource: new URL(PUBLIC_URL),
        resourceMetadataUrl: "https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
      }),
    ).rejects.toMatchObject({ code: OAuthErrorCode.InvalidToken });
  });
});
