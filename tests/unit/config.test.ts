import { describe, expect, it } from "vitest";
import { computeScopesForGates, loadConfig, ConfigError } from "../../src/config/index.js";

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
