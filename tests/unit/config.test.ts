import { describe, expect, it } from "vitest";
import {
  computeScopesForGates,
  describeConfig,
  loadConfig,
  validateHttpConfig,
  ConfigError,
} from "../../src/config/index.js";

describe("loadConfig", () => {
  it("applies documented defaults (Appendix C)", () => {
    const config = loadConfig({});
    expect(config.gates).toEqual({ write: false, interactions: false, messages: false, mod: false });
    expect(config.toolProfile).toBe("full");
    expect(config.nsfwPolicy).toBe("ask");
    expect(config.rateLimitQpm).toBe(60);
    expect(config.safeguards).toEqual({
      postsPerHour: 5,
      commentsPerHour: 30,
      messagesPerHour: 10,
      minIntervalMs: 15_000,
    });
    expect(config.redirectUri).toBe("http://localhost:8888/callback");
    expect(config.transport).toBe("stdio");
    expect(config.logLevel).toBe("info");
    expect(config.safeguardFile).toBe("~/.config/reddit-mcp-server/safeguards.json");
    expect(config.clientId).toBeUndefined();
    expect("liveTestsEnabled" in config).toBe(false);
  });

  it("accepts REDDIT_SAFEGUARD_FILE override", () => {
    expect(loadConfig({ REDDIT_SAFEGUARD_FILE: "/tmp/custom-safeguards.json" }).safeguardFile).toBe(
      "/tmp/custom-safeguards.json",
    );
  });

  it("parses booleans, integers, and gates", () => {
    const config = loadConfig({
      REDDIT_CLIENT_ID: "id",
      REDDIT_CLIENT_SECRET: "secret",
      REDDIT_ENABLE_WRITE: "true",
      REDDIT_ENABLE_MOD: "1",
      REDDIT_RATE_LIMIT_QPM: "50",
      REDDIT_TOOL_PROFILE: "minimal",
      REDDIT_NSFW_POLICY: "never",
      LOG_LEVEL: "debug",
    });
    expect(config.gates.write).toBe(true);
    expect(config.gates.mod).toBe(true);
    expect(config.gates.interactions).toBe(false);
    expect(config.rateLimitQpm).toBe(50);
    expect(config.toolProfile).toBe("minimal");
    expect(config.nsfwPolicy).toBe("never");
    expect(config.logLevel).toBe("debug");
  });

  it("rejects QPM above the 100 free-tier ceiling (Appendix C validation)", () => {
    expect(() => loadConfig({ REDDIT_RATE_LIMIT_QPM: "150" })).toThrow(ConfigError);
    expect(() => loadConfig({ REDDIT_RATE_LIMIT_QPM: "0" })).toThrow(ConfigError);
  });

  it("rejects invalid enums and booleans with explicit errors (fail-fast, no silent misconfiguration)", () => {
    expect(() => loadConfig({ REDDIT_TOOL_PROFILE: "everything" })).toThrow(/REDDIT_TOOL_PROFILE/);
    expect(() => loadConfig({ REDDIT_NSFW_POLICY: "sometimes" })).toThrow(/REDDIT_NSFW_POLICY/);
    expect(() => loadConfig({ MCP_TRANSPORT: "grpc" })).toThrow(/MCP_TRANSPORT/);
    expect(() => loadConfig({ REDDIT_ENABLE_WRITE: "maybe" })).toThrow(/Invalid boolean/);
  });

  it("accepts the http transport flag (Stage 6 stub handles it downstream)", () => {
    const config = loadConfig({ MCP_TRANSPORT: "http" });
    expect(config.transport).toBe("http");
  });

  it("does not require credentials at load time (AC-2: server starts without them)", () => {
    expect(() => loadConfig({})).not.toThrow();
  });

  it("supports an empty REDDIT_CLIENT_ID explicitly set to empty string", () => {
    expect(() => loadConfig({ REDDIT_CLIENT_ID: "" })).toThrow(/REDDIT_CLIENT_ID is set but empty/);
  });
});

describe("computeScopesForGates (Appendix B: least privilege)", () => {
  it("base user-mode scopes cover the 14 read tools", () => {
    const scopes = computeScopesForGates({ write: false, interactions: false, messages: false, mod: false });
    expect(scopes).toEqual(["history", "identity", "mysubreddits", "privatemessages", "read"]);
  });

  it("write gate adds submit/edit/report", () => {
    const scopes = computeScopesForGates({ write: true, interactions: false, messages: false, mod: false });
    expect(scopes).toContain("submit");
    expect(scopes).toContain("edit");
    expect(scopes).toContain("report");
    expect(scopes).not.toContain("vote");
  });

  it("interactions gate adds vote/save/subscribe", () => {
    const scopes = computeScopesForGates({ write: false, interactions: true, messages: false, mod: false });
    expect(scopes).toEqual(expect.arrayContaining(["vote", "save", "subscribe"]));
    expect(scopes).not.toContain("submit");
  });

  it("messages gate adds no extra scope (privatemessages is base for inbox)", () => {
    const withMessages = computeScopesForGates({ write: false, interactions: false, messages: true, mod: false });
    expect(withMessages).toEqual(computeScopesForGates({ write: false, interactions: false, messages: false, mod: false }));
  });

  it("mod gate adds the moderation scope set including verify-marked modconfig", () => {
    const scopes = computeScopesForGates({ write: false, interactions: false, messages: false, mod: true });
    expect(scopes).toEqual(
      expect.arrayContaining(["modposts", "modlog", "modcontributors", "modmail", "modself", "modconfig"]),
    );
  });

  it("all gates on produce the full scope set", () => {
    const scopes = computeScopesForGates({ write: true, interactions: true, messages: true, mod: true });
    expect(scopes.length).toBe(17); // 5 base + 3 write + 3 interactions + 6 mod
  });
});

/** A complete, valid HTTP env — the baseline each negative case mutates. */
const validHttpEnv: Record<string, string> = {
  MCP_TRANSPORT: "http",
  MCP_PUBLIC_URL: "https://mcp.example.com/reddit",
  MCP_OAUTH_ISSUER: "https://issuer.example.com",
  MCP_OAUTH_AUDIENCE: "reddit-mcp-server",
  MCP_TOKEN_KEY: "test-only-signing-key",
  MCP_TOKEN_KEY_ID: "kid-1",
};

describe("Stage 6 config surface (validation only; HTTP not wired)", () => {
  it("keeps stdio output byte-for-byte identical and ignores HTTP-only vars", () => {
    expect(describeConfig(loadConfig({}))).toBe(
      "profile=full nsfw=ask rateLimit=60qpm gates=none (read-only)",
    );
    const config = loadConfig({
      MCP_PUBLIC_URL: "http://example.com",
      MCP_TOKEN_KEY: "ignored",
      MCP_TRUST_PROXY: "not-a-boolean",
      MCP_GLOBAL_QPM: "999",
    });
    expect(config.transport).toBe("stdio");
    expect(config.trustProxy).toBe(false);
    // No validation is triggered on the stdio path.
    expect(() => loadConfig({}, { requireHttpConfig: false })).not.toThrow();
  });

  it("exposes documented Stage 6 defaults", () => {
    const config = loadConfig({ MCP_TRANSPORT: "http" });
    expect(config.httpHost).toBe("127.0.0.1");
    expect(config.httpPort).toBe(3000);
    expect(config.globalQpm).toBe(80);
    expect(config.perUserQpm).toBe(25);
    expect(config.tokenStoreDir).toBe("~/.config/reddit-mcp-server/tokens");
    expect(config.allowedOrigins).toEqual([]);
    expect(config.allowedHosts).toEqual([]);
    expect(config.trustProxy).toBe(false);
    expect(config.tokenStore).toBe("file");
  });

  it("reports every missing HTTP requirement in ONE actionable error", () => {
    let thrown: unknown;
    try {
      loadConfig({ MCP_TRANSPORT: "http" }, { requireHttpConfig: true });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    const message = (thrown as Error).message;
    expect(message).toContain("Invalid HTTP transport configuration");
    expect(message.match(/Invalid HTTP transport configuration/g)).toHaveLength(1);
    for (const name of ["MCP_PUBLIC_URL", "MCP_OAUTH_ISSUER", "MCP_OAUTH_AUDIENCE", "MCP_TOKEN_KEY"]) {
      expect(message).toContain(name);
    }
    // Direct validator entry point behaves the same.
    expect(() => validateHttpConfig(loadConfig({ MCP_TRANSPORT: "http" }))).toThrow(ConfigError);
  });

  it("accepts a complete HTTP config (key via MCP_TOKEN_KEY or MCP_TOKEN_KEY_FILE)", () => {
    expect(() => loadConfig(validHttpEnv, { requireHttpConfig: true })).not.toThrow();
    const viaFile = {
      MCP_TRANSPORT: "http",
      MCP_PUBLIC_URL: validHttpEnv.MCP_PUBLIC_URL,
      MCP_OAUTH_ISSUER: validHttpEnv.MCP_OAUTH_ISSUER,
      MCP_OAUTH_AUDIENCE: validHttpEnv.MCP_OAUTH_AUDIENCE,
      MCP_TOKEN_KEY_FILE: "/run/secrets/reddit-mcp.key",
    };
    expect(() => loadConfig(viaFile, { requireHttpConfig: true })).not.toThrow();
  });

  it("requires an https public URL (http only for loopback with the dev flag)", () => {
    expect(() =>
      loadConfig({ ...validHttpEnv, MCP_PUBLIC_URL: "http://mcp.example.com" }, { requireHttpConfig: true }),
    ).toThrow(/https/);
    expect(() =>
      loadConfig({ ...validHttpEnv, MCP_PUBLIC_URL: "http://localhost:3000" }, { requireHttpConfig: true }),
    ).toThrow(/loopback/);
    expect(() =>
      loadConfig(
        {
          ...validHttpEnv,
          MCP_PUBLIC_URL: "http://127.0.0.1:3000",
          MCP_DEV_INSECURE_HTTP: "true",
        },
        { requireHttpConfig: true },
      ),
    ).not.toThrow();
  });

  it("caps MCP_GLOBAL_QPM at 100", () => {
    expect(() =>
      loadConfig({ ...validHttpEnv, MCP_GLOBAL_QPM: "101" }, { requireHttpConfig: true }),
    ).toThrow(/MCP_GLOBAL_QPM/);
    expect(loadConfig({ ...validHttpEnv, MCP_GLOBAL_QPM: "100" }).globalQpm).toBe(100);
  });

  it("declares REDDIT_TOKEN_STORE=file|keychain (keychain deferred, not implemented)", () => {
    expect(loadConfig({}).tokenStore).toBe("file");
    expect(loadConfig({ REDDIT_TOKEN_STORE: "keychain" }).tokenStore).toBe("keychain");
    expect(() => loadConfig({ REDDIT_TOKEN_STORE: "cloud" })).toThrow(/REDDIT_TOKEN_STORE/);
  });

  it("never prints secrets in describeConfig, only public values", () => {
    const described = describeConfig(
      loadConfig({
        ...validHttpEnv,
        MCP_TOKEN_KEY: "super-secret-signing-value",
        REDDIT_CLIENT_SECRET: "client-secret-value",
        REDDIT_REFRESH_TOKEN: "refresh-token-value",
        MCP_PRINCIPAL_SALT: "principal-salt-value",
      }),
    );
    for (const secret of [
      "super-secret-signing-value",
      "client-secret-value",
      "refresh-token-value",
      "principal-salt-value",
    ]) {
      expect(described).not.toContain(secret);
    }
    expect(described).toContain("transport=http");
    expect(described).toContain("publicUrl=https://mcp.example.com/reddit");
    expect(described).toContain("issuer:https://issuer.example.com");
    expect(described).toContain("audience:reddit-mcp-server");
    expect(described).toContain("global:80qpm");
    expect(described).toContain("tokenStore=file");
    expect(described).toContain("keyId=kid-1");
  });
});
