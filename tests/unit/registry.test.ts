import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ALL_TOOLS, isToolAvailable, orderTools, selectTools } from "../../src/tools/registry.js";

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
