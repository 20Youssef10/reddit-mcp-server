/**
 * Stage 6 S8 — SSRF policy for OAuth discovery / JWKS endpoints.
 *
 * A pinned MCP_OAUTH_JWKS_URL is trusted configuration and is used verbatim.
 * Everything discovered from the AS is untrusted: HTTPS-only, no credentials,
 * every hop DNS-checked (loopback/private/link-local/metadata rejected), at
 * most two redirects, <=64 KiB, 3s deadline, and one uniform secret-free error.
 */

import { describe, expect, it, vi } from "vitest";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import {
  OAuthTokenVerifier,
  isDisallowedIp,
  type DnsLookup,
  type VerifierConfig,
} from "../../src/auth/verify.js";

const ISSUER = "https://as.example.com";
const AUDIENCE = "https://mcp.example.com/mcp";
const config: VerifierConfig = { oauthIssuer: ISSUER, oauthAudience: AUDIENCE };
const PUBLIC_IP = "93.184.216.34";

const dnsFrom = (map: Record<string, string[]>): DnsLookup => async (host) =>
  (map[host] ?? [PUBLIC_IP]).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

const goodDns = dnsFrom({ "as.example.com": [PUBLIC_IP], "cdn.example.com": [PUBLIC_IP] });

function discoveryResponse(jwksUri = `${ISSUER}/jwks`): Response {
  return Response.json({ issuer: ISSUER, jwks_uri: jwksUri });
}

describe("isDisallowedIp", () => {
  it("rejects loopback, private, link-local, metadata, CGNAT and IPv6 special ranges", () => {
    for (const ip of [
      "127.0.0.1",
      "127.255.255.255",
      "10.1.2.3",
      "192.168.1.1",
      "172.16.0.1",
      "172.31.255.255",
      "169.254.169.254",
      "169.254.170.2",
      "100.64.0.1",
      "100.127.255.255",
      "100.100.100.200",
      "0.0.0.0",
      "192.0.0.192",
      "192.0.0.1",
      "198.19.0.1",
      "240.1.1.1",
      "::1",
      "::ffff:127.0.0.1",
      "fc00::1",
      "fd00:ec2::254",
      "fe80::1",
      "ff02::1",
      "2001:db8::1",
    ]) {
      expect(isDisallowedIp(ip), ip).toBe(true);
    }
  });

  it("allows ordinary public addresses", () => {
    for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111", "8.8.8.8"]) {
      expect(isDisallowedIp(ip), ip).toBe(false);
    }
  });
});

describe("discovery SSRF policy", () => {
  it("uses a pinned JWKS URL directly, without any discovery fetch", async () => {
    const fetchImpl = vi.fn(async (): Promise<Response> => {
      throw new Error("no discovery fetch expected");
    });
    const verifier = new OAuthTokenVerifier(config, {
      jwksUrl: `${ISSUER}/pinned-jwks`,
      fetchImpl,
      dnsLookup: goodDns,
    });
    await expect(verifier.ready()).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails closed when DNS resolves the issuer to a disallowed address", async () => {
    const fetchImpl = vi.fn(async (): Promise<Response> => discoveryResponse());
    for (const bad of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "100.100.100.200", "fd00:ec2::254"]) {
      const verifier = new OAuthTokenVerifier(config, {
        fetchImpl,
        dnsLookup: dnsFrom({ "as.example.com": [bad] }),
      });
      await expect(verifier.ready()).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });
    }
    // Targets that fail the host-address check are never fetched.
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects ALL resolved addresses if any one is private (no fail-open on mixed DNS)", async () => {
    const fetchImpl = vi.fn(async (): Promise<Response> => discoveryResponse());
    const verifier = new OAuthTokenVerifier(config, {
      fetchImpl,
      dnsLookup: dnsFrom({ "as.example.com": [PUBLIC_IP, "10.0.0.9"] }),
    });
    await expect(verifier.ready()).rejects.toBeInstanceOf(OAuthError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails closed on DNS resolution errors with a secret-free error", async () => {
    const verifier = new OAuthTokenVerifier(config, {
      fetchImpl: vi.fn(async () => discoveryResponse()),
      dnsLookup: async () => {
        throw new Error("resolver leaked as.example.com internal detail");
      },
    });
    await expect(verifier.ready()).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });
    await expect(verifier.ready()).rejects.toThrow(/Could not discover a JWKS URI/);
    await expect(verifier.ready()).rejects.not.toThrow(/resolver leaked/);
  });

  it("rejects a discovered JWKS URI that is not HTTPS or carries credentials", async () => {
    for (const jwksUri of [
      "http://as.example.com/jwks",
      "https://user:pass@as.example.com/jwks",
      "https://as.example.com/jwks?token=secret",
    ]) {
      const verifier = new OAuthTokenVerifier(config, {
        fetchImpl: vi.fn(async () => discoveryResponse(jwksUri)),
        dnsLookup: goodDns,
      });
      await expect(verifier.ready()).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });
    }
  });

  it("re-checks DNS after a redirect and never fetches a private redirect target", async () => {
    const redirectTarget = "https://redirect.example.com/x";
    const fetchImpl = vi.fn(async (url: string): Promise<Response> => {
      if (url.includes("/openid-configuration")) {
        return new Response(null, { status: 302, headers: { Location: redirectTarget } });
      }
      return new Response(null, { status: 404 });
    });
    const checkedHosts: string[] = [];
    const dns: DnsLookup = async (host) => {
      checkedHosts.push(host);
      return [{ address: host === "redirect.example.com" ? "169.254.169.254" : PUBLIC_IP, family: 4 }];
    };
    const verifier = new OAuthTokenVerifier(config, { fetchImpl, dnsLookup: dns });
    await expect(verifier.ready()).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });
    // Redirect target was re-resolved and rejected; no request was sent to it.
    expect(checkedHosts).toContain("redirect.example.com");
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("redirect.example.com"))).toBe(false);
  });

  it("allows up to two redirects and rejects the third", async () => {
    const hosts = ["as.example.com", "a.example.com", "b.example.com", "c.example.com", "d.example.com"];
    const dns = dnsFrom(Object.fromEntries(hosts.map((host) => [host, [PUBLIC_IP]])));
    const makeFetch = (redirects: string[]) => {
      const calls: string[] = [];
      const impl = vi.fn(async (url: string): Promise<Response> => {
        calls.push(url);
        if (url.includes("/.well-known/")) {
          return new Response(null, { status: 302, headers: { Location: redirects[0] ?? "" } });
        }
        const index = redirects.indexOf(url);
        if (index >= 0 && index < redirects.length - 1) {
          return new Response(null, { status: 302, headers: { Location: redirects[index + 1] } });
        }
        if (index === redirects.length - 1) return discoveryResponse();
        return new Response(null, { status: 404 });
      });
      return { impl, calls };
    };

    // well-known -> a -> b(final document): two redirects are followed.
    const okFetch = makeFetch(["https://a.example.com/1", "https://b.example.com/2"]);
    const okVerifier = new OAuthTokenVerifier(config, { fetchImpl: okFetch.impl, dnsLookup: dns });
    await expect(okVerifier.ready()).resolves.toBeUndefined();
    expect(okFetch.calls).toHaveLength(3);

    // A third redirect (b -> c) must be refused.
    const tooManyFetch = makeFetch([
      "https://a.example.com/1",
      "https://b.example.com/2",
      "https://c.example.com/3",
      "https://d.example.com/final",
    ]);
    const tooManyVerifier = new OAuthTokenVerifier(config, { fetchImpl: tooManyFetch.impl, dnsLookup: dns });
    await expect(tooManyVerifier.ready()).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });
    // Each of the two well-known candidates makes three attempts (initial GET
    // plus two redirects) before the third redirect is refused.
    expect(tooManyFetch.calls).toHaveLength(6);
  });

  it("rejects a discovery body larger than 64 KiB", async () => {
    const fetchImpl = vi.fn(async (): Promise<Response> => new Response("x".repeat(64 * 1024 + 1)));
    const verifier = new OAuthTokenVerifier(config, { fetchImpl, dnsLookup: goodDns });
    await expect(verifier.ready()).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });
  });

  it("aborts a hanging discovery fetch at the overall deadline", async () => {
    const fetchImpl = vi.fn(
      (): Promise<Response> =>
        new Promise<Response>((_resolve, reject) => {
          // Capture through the call so the signal comes from the real request.
          void 0;
          setTimeout(() => reject(new Error("not aborted")), 500);
        }),
    );
    const verifier = new OAuthTokenVerifier(config, {
      fetchImpl,
      dnsLookup: goodDns,
      discoveryTimeoutMs: 25,
    });
    // Even a fetch that ignores the signal ultimately fails the discovery; the
    // deadline assertion is on the signal delivered to a cooperative fetch.
    const seen: AbortSignal[] = [];
    const cooperative = new OAuthTokenVerifier(config, {
      fetchImpl: (url, init) => {
        const signal = init?.signal as AbortSignal | undefined;
        if (signal) seen.push(signal);
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
      dnsLookup: goodDns,
      discoveryTimeoutMs: 25,
    });
    await expect(cooperative.ready()).rejects.toBeInstanceOf(OAuthError);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.aborted).toBe(true);
    await expect(verifier.ready()).rejects.toBeInstanceOf(OAuthError);
  });

  it("keeps discovery failures secret-free", async () => {
    const secretMarker = "TOP_SECRET_NONCE_8f7e6d5c";
    const verifier = new OAuthTokenVerifier(config, {
      fetchImpl: vi.fn(async () => discoveryResponse(`https://as.example.com/jwks#${secretMarker}`)),
      dnsLookup: goodDns,
    });
    try {
      await verifier.ready();
      throw new Error("expected discovery to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(OAuthError);
      expect((error as Error).message).not.toContain(secretMarker);
      expect((error as Error).message).not.toContain("as.example.com");
    }
  });
});
