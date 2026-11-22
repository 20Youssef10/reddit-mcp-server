import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import {
  ALL_TOOLS,
  availabilityForPrincipal,
  isToolAvailable,
  orderTools,
  registerTools,
  scopesFingerprint,
  selectTools,
  selectToolsForPrincipal,
} from "../../src/tools/registry.js";
import { RedditError } from "../../src/reddit/errors.js";
import type { ToolContext } from "../../src/tools/define.js";
import { principalHash, principalId, type Principal } from "../../src/auth/principal.js";
import { auditAttribution } from "../../src/services/audit.js";
import { runWithContext } from "../../src/util/request-context.js";

const noGates = { write: false, interactions: false, messages: false, mod: false };
const allGates = { write: true, interactions: true, messages: true, mod: true };

describe("tool registry (§10.7, FR-16)", () => {
  it("contains exactly the 39 planned tools (Appendix A)", () => {
    expect(ALL_TOOLS).toHaveLength(39);
    const names = ALL_TOOLS.map((t) => t.name);
    // Every Appendix A tool name present, no duplicates.
    expect(new Set(names).size).toBe(39);
    for (const expected of [
      "reddit_get_me",
      "reddit_get_subreddit",
      "reddit_get_subreddit_rules",
      "reddit_list_posts",
      "reddit_get_post",
      "reddit_get_comments",
      "reddit_search_posts",
      "reddit_search_subreddits",
      "reddit_get_user",
      "reddit_get_user_content",
      "reddit_get_my_subscriptions",
      "reddit_get_my_saved",
      "reddit_get_inbox",
      "reddit_get_flair_options",
      "reddit_submit_post",
      "reddit_submit_comment",
      "reddit_edit_content",
      "reddit_delete_content",
      "reddit_send_message",
      "reddit_mark_inbox_read",
      "reddit_report_content",
      "reddit_vote",
      "reddit_save",
      "reddit_unsave",
      "reddit_subscribe",
      "reddit_unsubscribe",
      "reddit_mod_list_subreddits",
      "reddit_mod_get_queue",
      "reddit_mod_approve",
      "reddit_mod_remove",
      "reddit_mod_get_log",
      "reddit_mod_get_banned",
      "reddit_mod_ban_user",
      "reddit_mod_unban_user",
      "reddit_mod_mute_user",
      "reddit_mod_modmail_list",
      "reddit_mod_modmail_reply",
      "reddit_mod_distinguish",
      "reddit_mod_set_post_moderation",
    ]) {
      expect(names).toContain(expected);
    }
  });

  it("domain counts match the plan: 14 read / 7 write / 5 interactions / 13 moderation", () => {
    const count = (domain: string) => ALL_TOOLS.filter((t) => t.domain === domain).length;
    expect(count("read")).toBe(14);
    expect(count("write")).toBe(7);
    expect(count("interactions")).toBe(5);
    expect(count("moderation")).toBe(13);
  });

  it("no credentials, gates off: exactly the 9 public read tools (AC-3 baseline)", () => {
    const selected = selectTools({ profile: "full", gates: noGates, userAuthAvailable: false });
    expect(selected.map((t) => t.name)).toEqual([
      "reddit_get_comments",
      "reddit_get_post",
      "reddit_get_subreddit",
      "reddit_get_subreddit_rules",
      "reddit_get_user",
      "reddit_get_user_content",
      "reddit_list_posts",
      "reddit_search_posts",
      "reddit_search_subreddits",
    ]);
  });

  it("user auth, gates off: all 14 read tools, nothing else", () => {
    const selected = selectTools({ profile: "full", gates: noGates, userAuthAvailable: true });
    expect(selected).toHaveLength(14);
    expect(selected.every((t) => t.domain === "read")).toBe(true);
    expect(selected.map((t) => t.name)).toContain("reddit_get_me");
  });

  it("user auth + all gates: all 39 tools", () => {
    const selected = selectTools({ profile: "full", gates: allGates, userAuthAvailable: true });
    expect(selected).toHaveLength(39);
  });

  it("messages gate is independent of the write gate (send_message)", () => {
    const writeOnly = selectTools({
      profile: "full",
      gates: { write: true, interactions: false, messages: false, mod: false },
      userAuthAvailable: true,
    });
    expect(writeOnly.map((t) => t.name)).not.toContain("reddit_send_message");
    const messagesOnly = selectTools({
      profile: "full",
      gates: { write: false, interactions: false, messages: true, mod: false },
      userAuthAvailable: true,
    });
    expect(messagesOnly.map((t) => t.name)).toContain("reddit_send_message");
    expect(messagesOnly.map((t) => t.name)).not.toContain("reddit_submit_post");
  });

  it("scope-based hiding: missing granted scopes remove tools entirely", () => {
    const selected = selectTools({
      profile: "full",
      gates: allGates,
      userAuthAvailable: true,
      grantedScopes: ["identity", "read", "history", "mysubreddits", "privatemessages", "submit", "edit", "report"],
    });
    const names = selected.map((t) => t.name);
    // All 14 reads + write gate tools present...
    expect(names).toContain("reddit_submit_post");
    expect(names).toContain("reddit_get_my_saved"); // history granted
    expect(names).toContain("reddit_delete_content"); // edit granted
    // ...but interactions and mod tools hidden (scopes not granted).
    expect(names).not.toContain("reddit_vote");
    expect(names).not.toContain("reddit_mod_get_queue");
    expect(names).toContain("reddit_send_message"); // privatemessages granted, messages gate on
  });

  it("profiles: minimal = 8 essentials (with auth), standard = 20, full = 39", () => {
    const minimal = selectTools({ profile: "minimal", gates: allGates, userAuthAvailable: true });
    expect(minimal).toHaveLength(8);
    expect(minimal.map((t) => t.name)).toEqual([
      "reddit_get_comments",
      "reddit_get_me",
      "reddit_get_post",
      "reddit_get_subreddit",
      "reddit_get_user",
      "reddit_list_posts",
      "reddit_search_posts",
      "reddit_search_subreddits",
    ]);

    const standard = selectTools({ profile: "standard", gates: allGates, userAuthAvailable: true });
    expect(standard).toHaveLength(20);

    const full = selectTools({ profile: "full", gates: allGates, userAuthAvailable: true });
    expect(full).toHaveLength(39);
  });

  it("ordering is deterministic: domain blocks, alphabetical within domain", () => {
    const first = orderTools([...ALL_TOOLS]).map((t) => t.name);
    const second = orderTools([...ALL_TOOLS].reverse()).map((t) => t.name);
    expect(first).toEqual(second);
    const domains = orderTools([...ALL_TOOLS]).map((t) => t.domain);
    const readIdx = domains.indexOf("read");
    const writeIdx = domains.indexOf("write");
    const interactionsIdx = domains.indexOf("interactions");
    const modIdx = domains.indexOf("moderation");
    expect(readIdx).toBeLessThan(writeIdx);
    expect(writeIdx).toBeLessThan(interactionsIdx);
    expect(interactionsIdx).toBeLessThan(modIdx);
  });

  it("every tool carries required metadata for the spec", () => {
    for (const tool of ALL_TOOLS) {
      expect(tool.description.length, `${tool.name} description`).toBeGreaterThan(40);
      expect(tool.title, `${tool.name} title`).toBeTruthy();
      expect(tool.annotations, `${tool.name} annotations`).toBeDefined();
      expect(tool.inputSchema, `${tool.name} inputSchema`).toBeDefined();
      if (tool.gate !== undefined) {
        expect(tool.requiresUserAuth, `${tool.name} gated tools need user auth`).toBe(true);
      }
    }
  });

  it("destructive annotations match Appendix A (DE tools)", () => {
    const destructive = ALL_TOOLS.filter((t) => t.annotations.destructiveHint).map((t) => t.name);
    expect(destructive.sort()).toEqual(
      [
        "reddit_delete_content",
        "reddit_mod_ban_user",
        "reddit_mod_mute_user",
        "reddit_mod_remove",
      ].sort(),
    );
  });

  it("content-returning tools carry the untrusted-content warning (§11.6)", () => {
    for (const name of [
      "reddit_list_posts",
      "reddit_get_post",
      "reddit_get_comments",
      "reddit_get_user_content",
      "reddit_get_inbox",
      "reddit_mod_get_queue",
      "reddit_mod_modmail_list",
      "reddit_search_posts",
    ]) {
      const tool = ALL_TOOLS.find((t) => t.name === name)!;
      expect(tool.description, name).toContain("untrusted");
    }
  });

  it("policy-edge tools require explicit confirm=true (vote, send_message, delete, ban)", () => {
    for (const name of ["reddit_vote", "reddit_send_message", "reddit_delete_content", "reddit_mod_ban_user"]) {
      const tool = ALL_TOOLS.find((t) => t.name === name)!;
      const shape = tool.inputSchema.shape as Record<string, { description?: string }>;
      expect(shape.confirm, `${name} must declare a confirm field`).toBeDefined();
      const json = z.toJSONSchema(tool.inputSchema, { io: "input" }) as { properties: Record<string, { const?: unknown; description?: string }> };
      expect(json.properties.confirm!, `${name} confirm must be literal true`).toMatchObject({ type: "boolean", const: true });
      expect(json.properties.confirm!.description ?? "", `${name} confirm must reference human confirmation`).toMatch(/human|explicit/i);
    }
  });

  it("isToolAvailable applies all four filters independently", () => {
    const tool = ALL_TOOLS.find((t) => t.name === "reddit_vote")!;
    expect(isToolAvailable(tool, { profile: "full", gates: allGates, userAuthAvailable: true })).toBe(true);
    expect(isToolAvailable(tool, { profile: "full", gates: noGates, userAuthAvailable: true })).toBe(false);
    expect(isToolAvailable(tool, { profile: "full", gates: allGates, userAuthAvailable: false })).toBe(false);
    expect(isToolAvailable(tool, { profile: "standard", gates: allGates, userAuthAvailable: true })).toBe(false);
    expect(
      isToolAvailable(tool, { profile: "full", gates: allGates, userAuthAvailable: true, grantedScopes: ["read"] }),
    ).toBe(false);
  });
});

describe("Stage 6 per-principal tool availability", () => {
  const aliceId = principalId("https://issuer.example", "alice");
  const bobId = principalId("https://issuer.example", "bob");
  const baseScopes = ["identity", "read", "history", "mysubreddits", "privatemessages"];
  const readOnly: Principal = { id: aliceId, issuer: "https://issuer.example", subject: "alice", redditScopes: baseScopes };
  const full: Principal = {
    id: bobId,
    issuer: "https://issuer.example",
    subject: "bob",
    redditScopes: [...baseScopes, "submit", "edit", "report", "vote", "save", "subscribe"],
  };
  const base = { profile: "full" as const, gates: allGates, userAuthAvailable: false };

  it("resolves auth + granted scopes from each principal, not one boot-time value", () => {
    const a = availabilityForPrincipal(base, readOnly);
    expect(a.userAuthAvailable).toBe(true);
    expect(a.grantedScopes).toEqual(baseScopes);
    expect(availabilityForPrincipal(base, undefined)).toBe(base);
  });

  it("two principals with different scopes see different tool sets", () => {
    const aNames = selectToolsForPrincipal(base, readOnly).map((t) => t.name);
    const bNames = selectToolsForPrincipal(base, full).map((t) => t.name);
    expect(aNames).not.toContain("reddit_submit_post");
    expect(aNames).not.toContain("reddit_vote");
    expect(bNames).toContain("reddit_submit_post");
    expect(bNames).toContain("reddit_vote");
    expect(aNames.length).toBeLessThan(bNames.length);
  });

  it("scope fingerprints are stable, order-independent, and never raw scopes", () => {
    expect(scopesFingerprint(["read", "identity"])).toBe(scopesFingerprint(["identity", "read"]));
    expect(scopesFingerprint(["read"])).not.toBe(scopesFingerprint(["submit"]));
    expect(scopesFingerprint(["identity", "read"])).not.toContain("identity");
    expect(scopesFingerprint(undefined)).toBe("unknown");
  });

  it("a limited principal cannot invoke a hidden tool even by direct call", async () => {
    const spec = ALL_TOOLS.find((t) => t.name === "reddit_submit_post")!;
    const audit = { record: vi.fn().mockResolvedValue(true) };
    const ctx = {
      reddit: { submitPost: vi.fn().mockResolvedValue({ data: { thingId: "t3_x" }, text: "ok" }) },
      audit,
      cache: { invalidateUserScoped: vi.fn() },
      safeguards: { check: vi.fn(), record: vi.fn() },
      logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as ToolContext;
    const server = new McpServer({ name: "t", version: "1" });
    // Registered under the FULL surface (as an older tools/list might advertise).
    const [tool] = registerTools(server, [spec], ctx, {
      profile: "full",
      gates: allGates,
      userAuthAvailable: true,
      grantedScopes: full.redditScopes,
    });
    const result = (await runWithContext(
      { scope: { requiredScopes: [] }, principal: readOnly },
      () => tool!.handler({ subreddit: "test", title: "hi", kind: "self", text: "body" } as never, {} as never),
    )) as { isError?: boolean; _meta?: Record<string, { code?: string }> };
    expect(result.isError).toBe(true);
    expect(result._meta?.["reddit.error"]?.code).toBe("SCOPE_MISSING");
    expect(ctx.reddit.submitPost).not.toHaveBeenCalled();
  });

  it("audit attribution hashes the principal and carries safe request metadata", async () => {
    const attr = auditAttribution(full, { clientId: "client-42", requestId: "req-99" });
    expect(attr.principal).toBe(principalHash(bobId));
    expect(attr.issuer).toBe("https://issuer.example");
    expect(attr.clientId).toBe("client-42");
    expect(attr.requestId).toBe("req-99");
    expect(JSON.stringify(attr)).not.toContain("bob");
    expect(auditAttribution(undefined)).toEqual({});
  });

  it("a successful mutation writes hashed principal attribution to the audit entry", async () => {
    const spec = ALL_TOOLS.find((t) => t.name === "reddit_submit_post")!;
    const audit = { record: vi.fn().mockResolvedValue(true) };
    const ctx = {
      reddit: { submitPost: vi.fn().mockResolvedValue({ data: { thingId: "t3_x" }, text: "ok" }) },
      audit,
      cache: { invalidateUserScoped: vi.fn() },
      safeguards: { check: vi.fn(), record: vi.fn() },
      logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as ToolContext;
    const server = new McpServer({ name: "t", version: "1" });
    const [tool] = registerTools(server, [spec], ctx, {
      profile: "full",
      gates: allGates,
      userAuthAvailable: true,
      grantedScopes: full.redditScopes,
    });
    await runWithContext(
      { scope: { requiredScopes: [] }, principal: full },
      () => tool!.handler({ subreddit: "test", title: "hi", kind: "self", text: "body" } as never, {} as never),
    );
    const entry = audit.record.mock.calls[0]![0] as Record<string, unknown>;
    expect(entry.principal).toBe(principalHash(bobId));
    expect(entry.issuer).toBe("https://issuer.example");
    expect(entry.user).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("bob");
    expect(ctx.cache.invalidateUserScoped).toHaveBeenCalledWith(bobId);
  });
});

describe("runtime error enrichment (H2) and mutation cache behaviour (H1)", () => {
  function makeCtx() {
    const cache = { invalidateUserScoped: vi.fn() };
    const audit = { record: vi.fn().mockResolvedValue(true) };
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const ctx = {
      reddit: {
        vote: async () => {
          throw new RedditError({ code: "SCOPE_MISSING", message: "Reddit denied the request", scope: "vote" });
        },
      },
      cache,
      audit,
      safeguards: { check: vi.fn(), record: vi.fn() },
      requestScope: { requiredScopes: [] as string[] },
      logger,
    } as unknown as ToolContext;
    return { ctx, cache, audit, logger };
  }

  it("pre-handler gate rejection returns a GATE_DISABLED envelope with an env-var hint (H5)", async () => {
    const { ctx } = makeCtx();
    const server = new McpServer({ name: "t", version: "1" });
    const spec = ALL_TOOLS.find((t) => t.name === "reddit_vote")!;
    const [registered] = registerTools(server, [spec], ctx, {
      profile: "full",
      gates: { write: false, interactions: false, messages: false, mod: false },
      userAuthAvailable: true,
    });
    const result = (await registered!.handler({} as never, {} as never)) as {
      isError?: boolean;
      resultType?: string;
      _meta?: Record<string, Record<string, unknown>>;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.resultType).toBe("complete");
    expect(result.content[0]!.text).toContain("gate is off");
    const meta = result._meta?.["reddit.error"];
    expect(meta?.code).toBe("GATE_DISABLED");
    expect(meta?.gate).toBe("interactions");
    expect(meta?.hint).toContain("REDDIT_ENABLE_INTERACTIONS");
    expect(JSON.stringify(meta)).not.toMatch(/secret|token|password/i);
  });

  it("pre-handler auth rejection returns an AUTH_REQUIRED envelope with a login hint (H5)", async () => {
    const { ctx } = makeCtx();
    const server = new McpServer({ name: "t", version: "1" });
    const spec = ALL_TOOLS.find((t) => t.name === "reddit_vote")!;
    const [registered] = registerTools(server, [spec], ctx, {
      profile: "full",
      gates: { write: false, interactions: true, messages: false, mod: false },
      userAuthAvailable: false,
    });
    const result = (await registered!.handler({} as never, {} as never)) as {
      isError?: boolean;
      _meta?: Record<string, Record<string, unknown>>;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("npm run login");
    expect(result._meta?.["reddit.error"]?.code).toBe("AUTH_REQUIRED");
    expect(result._meta?.["reddit.error"]?.hint).toContain("npm run login");
  });

  it("unexpected internal errors get an INTERNAL envelope without leaking internals (H5)", async () => {
    const { ctx } = makeCtx();
    const broken = {
      ...ctx,
      reddit: {
        vote: async () => {
          throw new Error("secret internal detail /token=xyz");
        },
      },
    } as unknown as ToolContext;
    const server = new McpServer({ name: "t", version: "1" });
    const spec = ALL_TOOLS.find((t) => t.name === "reddit_vote")!;
    const [registered] = registerTools(server, [spec], broken, {
      profile: "full",
      gates: { write: false, interactions: true, messages: false, mod: false },
      userAuthAvailable: true,
    });
    const result = (await registered!.handler(
      { thing_id: "t3_abc123", direction: "up", confirm: true } as never,
      {} as never,
    )) as {
      isError?: boolean;
      _meta?: Record<string, Record<string, unknown>>;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result._meta?.["reddit.error"]?.code).toBe("INTERNAL");
    expect(JSON.stringify(result._meta)).not.toMatch(/secret|token|xyz/i);
    expect(result.content[0]!.text).toContain("Unexpected internal error");
  });

  it("enriches SCOPE_MISSING with the tool's gate and does not invalidate cache on failure", async () => {
    const { ctx, cache } = makeCtx();
    const server = new McpServer({ name: "t", version: "1" });
    const spec = ALL_TOOLS.find((t) => t.name === "reddit_vote")!;
    const [registered] = registerTools(server, [spec], ctx, {
      profile: "full",
      gates: { write: false, interactions: true, messages: false, mod: false },
      userAuthAvailable: true,
    });
    const result = (await registered!.handler(
      { thing_id: "t3_abc123", direction: "up", confirm: true } as never,
      {} as never,
    )) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    const text = result.content[0]!.text;
    expect(text).toContain("SCOPE_MISSING");
    expect(text).toContain("vote");
    expect(text).toContain("Enable the interactions gate and re-login with the expanded scope set.");
    expect(cache.invalidateUserScoped).not.toHaveBeenCalled();
  });
});
