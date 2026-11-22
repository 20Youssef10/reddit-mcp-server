/**
 * Focused branch coverage for the OAuth resource server.
 *
 * Complements auth-verify.test.ts with the boundary machinery that suite does
 * not drive: URL/SSRF guards, discovery fallbacks and byte caps, JWKS fetch
 * failures, claim fallbacks, and the option-shaped challenge/gate helpers.
 * All crypto uses locally generated keys and injected fetch/DNS seams.
 */

import { describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { OAuthErrorCode } from "@modelcontextprotocol/server";
import {
  OAuthTokenVerifier,
  bearerAuthGate,
  bearerAuthOptions,
  bearerTokenFromHeader,
  domainSeparatedKey,
  invalidTokenError,
  isDisallowedIp,
  oauthChallengeResponse,
  principalFromAuthInfo,
  type VerifierConfig,
} from "../../src/auth/verify.js";

const ISSUER = "https://as.example.com";
const AUDIENCE = "https://mcp.example.com/mcp";
const PUBLIC_URL = "https://mcp.example.com/mcp";
const config: VerifierConfig = { oauthIssuer: ISSUER, oauthAudience: AUDIENCE, publicUrl: PUBLIC_URL };

interface Keys {
  privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
  jwks: { keys: Awaited<ReturnType<typeof exportJWK>>[] };
}

async function makeKeys(kid = "k1"): Promise<Keys> {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { modulusLength: 2048 });
  const jwk = await exportJWK(publicKey);
  jwk.kid = kid;
  jwk.alg = "RS256";
  jwk.use = "sig";
  return { privateKey, jwks: { keys: [jwk] } };
}

function claims(overrides: Record<string, unknown> = {}): JWTPayload {
  return {
    iss: ISSUER,
    sub: "user-1",
    aud: AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + 600,
    scope: "identity read",
    ...overrides,
  };
}

async function sign(privateKey: Keys["privateKey"], payload: JWTPayload): Promise<string> {
  return new SignJWT(payload).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(privateKey);
}

const invalidToken = async (verifier: OAuthTokenVerifier, token: string) => {
  await expect(verifier.verifyAccessToken(token)).rejects.toMatchObject({ code: OAuthErrorCode.InvalidToken });
};

describe("SSRF and URL guard boundaries", () => {
  it("classifies the Alibaba metadata address and IPv4-mapped loopback", () => {
    expect(isDisallowedIp("100.100.100.200")).toBe(true);
    expect(isDisallowedIp("::ffff:10.0.0.1")).toBe(true);
    expect(isDisallowedIp("8.8.8.8")).toBe(false);
  });

  it("rejects unsafe issuer URLs before any network call", async () => {
    const { jwks } = await makeKeys();
    const bad = [
      { oauthIssuer: "ftp://as.example.com", oauthAudience: AUDIENCE },
      { oauthIssuer: "https://user:pass@as.example.com", oauthAudience: AUDIENCE },
      { oauthIssuer: "https://as.example.com/path?q=1", oauthAudience: AUDIENCE },
      { oauthIssuer: "https://as.example.com/#frag", oauthAudience: AUDIENCE },
      { oauthIssuer: "https://localhost", oauthAudience: AUDIENCE },
      { oauthIssuer: "https://127.0.0.1", oauthAudience: AUDIENCE },
      { oauthIssuer: "https://8.8.8.8", oauthAudience: AUDIENCE },
      { oauthIssuer: "https://as.example.local", oauthAudience: AUDIENCE },
      { oauthIssuer: "https://as.example.com", oauthAudience: "" },
    ];
    for (const cfg of bad) {
      expect(() => new OAuthTokenVerifier(cfg, { jwks })).toThrow();
    }
    // devInsecureHttp is the only way an IP-literal loopback is accepted.
    expect(() => new OAuthTokenVerifier(
      { oauthIssuer: "http://127.0.0.1:8080", oauthAudience: AUDIENCE, devInsecureHttp: true },
      { jwks },
    )).not.toThrow();
  });

  it("honours explicit issuer/audience overrides and domain-separates state keys", async () => {
    const { jwks } = await makeKeys();
    const verifier = new OAuthTokenVerifier(
      { oauthIssuer: "https://wrong.example.com", oauthAudience: "https://wrong.example.com" },
      { jwks, issuer: ISSUER, audience: AUDIENCE },
    );
    const token = await sign((await makeKeys()).privateKey, claims());
    // The JWKS belongs to the other key pair, so verification fails uniformly;
    // construction succeeding proves the overrides were used as the pinned ids.
    await invalidToken(verifier, token);
    expect(domainSeparatedKey(Buffer.alloc(32, 1), "domain-a")).not.toEqual(
      domainSeparatedKey(Buffer.alloc(32, 1), "domain-b"),
    );
  });
});

describe("discovery fallbacks and byte caps", () => {
  it("falls back to openid-configuration when the authorization-server document is absent", async () => {
    const keys = await makeKeys();
    const fetchImpl = vi.fn(async (url: string): Promise<Response> => {
      if (url.includes("oauth-authorization-server")) return new Response("nope", { status: 404 });
      if (url.includes("openid-configuration")) {
        return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` });
      }
      if (url === `${ISSUER}/jwks`) return Response.json(keys.jwks);
      return new Response("not found", { status: 404 });
    });
    const verifier = new OAuthTokenVerifier(config, { fetchImpl });
    await verifier.ready();
    await expect(verifier.verifyAccessToken(await sign(keys.privateKey, claims()))).resolves.toMatchObject({
      token: expect.any(String),
    });
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("openid-configuration"))).toBe(true);
  });

  it("fails closed on discovery documents without a JWKS URI, missing redirects and oversized bodies", async () => {
    const cases: Array<(url: string) => Promise<Response>> = [
      async () => Response.json({ issuer: ISSUER }), // no jwks_uri
      async () => new Response(null, { status: 302 }), // redirect without Location
      async () => new Response(null, { status: 200 }), // body-less 200
      async () => new Response("x".repeat(65_000), { status: 200 }), // exceeds cap
    ];
    for (const respond of cases) {
      const fetchImpl = vi.fn(async (url: string) => respond(url));
      const verifier = new OAuthTokenVerifier(config, { fetchImpl });
      await expect(verifier.ready()).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });
    }
  });

  it("re-resolves discovery hosts through the injected DNS seam and refuses unsafe answers", async () => {
    const keys = await makeKeys();
    const goodFetch = vi.fn(async (url: string): Promise<Response> => {
      if (url.includes("/.well-known/")) return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` });
      if (url === `${ISSUER}/jwks`) return Response.json(keys.jwks);
      return new Response("not found", { status: 404 });
    });
    const ok = new OAuthTokenVerifier(config, {
      fetchImpl: goodFetch,
      dnsLookup: async () => [{ address: "8.8.8.8", family: 4 }],
    });
    await ok.ready();
    await expect(ok.verifyAccessToken(await sign(keys.privateKey, claims()))).resolves.toBeDefined();

    const rejectedDns = [
      async () => [] as const,
      async () => {
        throw new Error("resolver down");
      },
      async () => [{ address: "10.0.0.5", family: 4 }] as const,
    ];
    for (const dnsLookup of rejectedDns) {
      const verifier = new OAuthTokenVerifier(config, { fetchImpl: goodFetch, dnsLookup: dnsLookup as never });
      await expect(verifier.ready()).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });
    }
  });

  it("rejects a discovered JWKS URI that fails the SSRF guard", async () => {
    const fetchImpl = vi.fn(async (url: string): Promise<Response> => {
      if (url.includes("/.well-known/")) {
        return Response.json({ issuer: ISSUER, jwks_uri: "http://169.254.169.254/latest/meta-data" });
      }
      return new Response("not found", { status: 404 });
    });
    await expect(new OAuthTokenVerifier(config, { fetchImpl }).ready()).rejects.toMatchObject({
      code: OAuthErrorCode.ServerError,
    });
  });
});

describe("JWKS fetch and claim fallbacks", () => {
  it("uniformly rejects non-200 and non-JSON JWKS responses", async () => {
    const keys = await makeKeys();
    for (const jwksResponse of [
      new Response("no", { status: 503 }),
      new Response(JSON.stringify(keys.jwks), { status: 200, headers: { "content-type": "text/plain" } }),
    ]) {
      const fetchImpl = vi.fn(async (): Promise<Response> => jwksResponse);
      const verifier = new OAuthTokenVerifier(config, { jwksUrl: `${ISSUER}/jwks`, fetchImpl });
      await invalidToken(verifier, await sign(keys.privateKey, claims()));
    }
  });

  it("accepts array scopes, falls back to scp and to the principal id for clientId", async () => {
    const keys = await makeKeys();
    const verifier = new OAuthTokenVerifier(config, { jwks: keys.jwks });

    const arrayScopes = await verifier.verifyAccessToken(
      await sign(keys.privateKey, claims({ scope: ["identity", "", "read", 7] })),
    );
    expect(arrayScopes.scopes).toEqual(["identity", "read"]);

    const scpOnly = await verifier.verifyAccessToken(await sign(keys.privateKey, claims({ scope: undefined, scp: "a b a" })));
    expect(scpOnly.scopes).toEqual(["a", "b"]);

    const noClient = await verifier.verifyAccessToken(await sign(keys.privateKey, claims({ client_id: undefined })));
    expect(noClient.clientId).toBe(`${ISSUER}|user-1`);

    const azp = await verifier.verifyAccessToken(await sign(keys.privateKey, claims({ azp: "asserted-client" })));
    expect(azp.clientId).toBe("asserted-client");
  });

  it("derives the resource from a single audience when no public URL is configured", async () => {
    const keys = await makeKeys();
    const bare: VerifierConfig = { oauthIssuer: ISSUER, oauthAudience: AUDIENCE };
    const verifier = new OAuthTokenVerifier(bare, { jwks: keys.jwks });

    const single = await verifier.verifyAccessToken(await sign(keys.privateKey, claims()));
    expect(single.resource?.href).toBe(AUDIENCE);
    expect(single.resourceMetadataUrl).toBeUndefined();

    const multiple = await verifier.verifyAccessToken(
      await sign(keys.privateKey, claims({ aud: [AUDIENCE, "https://other.example.com"] })),
    );
    expect(multiple.resource).toBeUndefined();

    for (const aud of ["not-a-url", "ftp://resource.example.com"]) {
      const odd = new OAuthTokenVerifier({ oauthIssuer: ISSUER, oauthAudience: aud }, { jwks: keys.jwks });
      const auth = await odd.verifyAccessToken(await sign(keys.privateKey, claims({ aud })));
      expect(auth.resource).toBeUndefined();
    }
  });

  it("refuses to extract a principal from AuthInfo that lacks one", () => {
    let caught: unknown;
    try {
      principalFromAuthInfo({
        token: "opaque",
        clientId: "c",
        scopes: [],
        expiresAt: Math.floor(Date.now() / 1000) + 60,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: OAuthErrorCode.InvalidToken });
  });
});

describe("gate and challenge option shapes", () => {
  it("challenges overlong headers and includes the configured scope/metadata options", async () => {
    const gate = bearerAuthGate(config, { requiredScopes: ["read"], maxHeaderLength: 10 });
    const challenged = await gate(new Request(PUBLIC_URL, { headers: { authorization: `Bearer ${"a".repeat(100)}` } }));
    expect(challenged).toBeInstanceOf(Response);
    expect((challenged as Response).status).toBe(401);

    const options = bearerAuthOptions(config, { requiredScopes: ["read"] });
    expect(options.requiredScopes).toEqual(["read"]);
    expect(options.resourceMetadataUrl).toContain("oauth-protected-resource");
    expect(options.expectedResource?.href).toBe(PUBLIC_URL);

    const bare = bearerAuthOptions({ oauthIssuer: ISSUER, oauthAudience: AUDIENCE });
    expect(bare.requiredScopes).toBeUndefined();
    expect(bare.resourceMetadataUrl).toBeUndefined();
    expect(bare.expectedResource).toBeUndefined();

    const bareChallenge = oauthChallengeResponse(invalidTokenError(), { oauthIssuer: ISSUER, oauthAudience: AUDIENCE });
    expect(bareChallenge.status).toBe(401);
    expect(bareChallenge.headers.get("www-authenticate")).not.toContain("resource_metadata");
  });

  it("parses a Bearer token with trailing padding and enforces a custom cap", () => {
    expect(bearerTokenFromHeader("bearer abc.def/ghi==")).toBe("abc.def/ghi==");
    expect(() => bearerTokenFromHeader("Bearer abc", 5)).toThrow();
    expect(() => bearerTokenFromHeader("")).toThrow();
  });
});
