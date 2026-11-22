import { describe, expect, it } from "vitest";
import {
  authorizationServerMetadataFor,
  authMetadataOptionsFor,
  isOAuthMetadataPath,
  oauthMetadataGateFor,
  oauthMetadataResponseFor,
  prmDocument,
  prmResponse,
  resourceMetadataUrl,
} from "../../src/auth/metadata.js";
import type { AppConfig } from "../../src/config/index.js";

const config = {
  publicUrl: "https://mcp.example.com/mcp",
  oauthIssuer: "https://as.example.com",
  tokenKey: "DO-NOT-LEAK-THIS-SECRET-KEY-MATERIAL",
} as AppConfig;

const gates = {
  write: true,
  interactions: false,
  messages: false,
  mod: true,
};

describe("OAuth protected resource metadata", () => {
  it("builds the PRM document with the SDK builder", async () => {
    const document = prmDocument({ ...config, gates });
    expect(document.resource).toBe("https://mcp.example.com/mcp");
    expect(document.authorization_servers).toEqual(["https://as.example.com"]);
    expect(document.scopes_supported).toEqual(
      expect.arrayContaining(["identity", "read", "submit", "modposts"]),
    );
    expect(document).not.toHaveProperty("tokenKey");
    expect(JSON.stringify(document)).not.toContain("DO-NOT-LEAK");
  });

  it("serves PRM as a JSON response with CORS and no-store", async () => {
    const response = prmResponse({ ...config, gates });
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.resource).toBe("https://mcp.example.com/mcp");
  });

  it("advertises the exact URL used in WWW-Authenticate challenges", () => {
    expect(resourceMetadataUrl(config)).toBe(
      "https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
    );
    expect(authMetadataOptionsFor(config).resourceServerUrl.href).toBe(config.publicUrl);
  });

  it("serves AS metadata from the configured issuer, never Reddit", async () => {
    const response = oauthMetadataResponseFor(config);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.issuer).toBe("https://as.example.com");
    expect(JSON.stringify(body)).not.toMatch(/reddit/i);
    expect(authorizationServerMetadataFor(config).authorization_endpoint).toBe(
      "https://as.example.com/authorize",
    );
  });

  it("refuses to advertise Reddit as an authorization server", () => {
    expect(() =>
      oauthMetadataResponseFor({ ...config, oauthIssuer: "https://www.reddit.com" }),
    ).toThrow(/Reddit is not an OAuth Authorization Server/);
  });

  it("requires public URL and issuer instead of emitting partial documents", () => {
    expect(() => prmResponse({ ...config, publicUrl: undefined })).toThrow(/MCP_PUBLIC_URL/);
    expect(() => oauthMetadataResponseFor({ ...config, oauthIssuer: undefined })).toThrow(/MCP_OAUTH_ISSUER/);
  });

  it("SDK gate serves both well-known documents and ignores other paths", () => {
    const gate = oauthMetadataGateFor(config, { scopesSupported: ["mcp"] });
    const prm = gate(new Request("https://mcp.example.com/.well-known/oauth-protected-resource/mcp"));
    const as = gate(new Request("https://mcp.example.com/.well-known/oauth-authorization-server"));
    expect(prm?.status).toBe(200);
    expect(as?.status).toBe(200);
    expect(gate(new Request("https://mcp.example.com/mcp"))).toBeUndefined();
    expect(isOAuthMetadataPath("/.well-known/oauth-protected-resource/mcp")).toBe(true);
    expect(isOAuthMetadataPath("/.well-known/oauth-authorization-server")).toBe(true);
    expect(isOAuthMetadataPath("/mcp")).toBe(false);
  });
});
