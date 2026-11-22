/**
 * Tool-metadata regression suite (V10): declarative contracts that must hold
 * for all 39 tools — safe unique names, untrusted-content framing, the V4
 * annotation policy, depth-schema/config agreement and secret-free error
 * envelopes. This is a test only; no runtime string policing is added.
 */

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import { ALL_TOOLS, registerTools } from "../../src/tools/registry.js";
import {
  annotationsFor,
  UNTRUSTED_CONTENT_WARNING,
  type ToolContext,
} from "../../src/tools/define.js";
import { loadConfig } from "../../src/config/index.js";
import { RedditError } from "../../src/reddit/errors.js";

const NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

const CONTENT_RETURNING = new Set([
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
  "reddit_mod_get_queue",
  "reddit_mod_modmail_list",
]);

/** Pinned high-impact destructive set (also pinned by the protocol suite). */
const DESTRUCTIVE = new Set([
  "reddit_delete_content",
  "reddit_mod_ban_user",
  "reddit_mod_mute_user",
  "reddit_mod_remove",
]);

/** Tools that create a new thing or external side effect (non-idempotent). */
const CREATE = new Set([
  "reddit_submit_post",
  "reddit_submit_comment",
  "reddit_send_message",
  "reddit_mod_modmail_reply",
]);

describe("tool metadata regression (V10)", () => {
  it("contains 39 tools with safe, unique names and unique titles", () => {
    expect(ALL_TOOLS).toHaveLength(39);
    const names = ALL_TOOLS.map((tool) => tool.name);
    const titles = ALL_TOOLS.map((tool) => tool.title);
    for (const name of names) expect(name, name).toMatch(NAME_RE);
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(titles).size).toBe(titles.length);
    for (const title of titles) expect(title.trim().length).toBeGreaterThan(0);
  });

  it("every content-returning tool carries the untrusted-content warning", () => {
    for (const tool of ALL_TOOLS) {
      if (!CONTENT_RETURNING.has(tool.name)) continue;
      expect(tool.description, tool.name).toContain(UNTRUSTED_CONTENT_WARNING);
    }
  });

  it("annotations satisfy the V4 policy for every tool", () => {
    expect(new Set(ALL_TOOLS.filter((t) => t.annotations.destructiveHint).map((t) => t.name))).toEqual(DESTRUCTIVE);
    for (const tool of ALL_TOOLS) {
      const kind = !tool.mutating
        ? "read"
        : DESTRUCTIVE.has(tool.name)
          ? "remove"
          : CREATE.has(tool.name)
            ? "create"
            : "toggle";
      expect(tool.annotations, tool.name).toEqual(annotationsFor(kind, tool.annotations.openWorldHint));
    }
  });

  it("comment-depth schema maximum matches configured budget (default 6, max 10)", () => {
    const comments = ALL_TOOLS.find((tool) => tool.name === "reddit_get_comments")!;
    const shape = comments.inputSchema.shape as Record<string, z.ZodTypeAny>;
    const rawDepth = shape.depth!;
    const depth = rawDepth instanceof z.ZodOptional ? rawDepth.unwrap() : rawDepth;
    const json = z.toJSONSchema(depth) as { maximum?: number };
    expect(json.maximum).toBe(loadConfig({}).budgets.commentMaxDepth);
    expect(comments.inputSchema.safeParse({ post_id: "abc123", depth: 10 }).success).toBe(true);
    expect(comments.inputSchema.safeParse({ post_id: "abc123", depth: 11 }).success).toBe(false);
  });

  it("submit_post accepts an explicit boolean resubmit and rejects non-booleans (V1)", () => {
    const submit = ALL_TOOLS.find((tool) => tool.name === "reddit_submit_post")!;
    const base = { subreddit: "test", title: "hello", kind: "self", text: "body" };
    expect(submit.inputSchema.safeParse(base).success).toBe(true);
    expect(submit.inputSchema.safeParse({ ...base, resubmit: true }).success).toBe(true);
    expect(submit.inputSchema.safeParse({ ...base, resubmit: false }).success).toBe(true);
    expect(submit.inputSchema.safeParse({ ...base, resubmit: "yes" }).success).toBe(false);
    expect(submit.inputSchema.safeParse({ ...base, resubmit: 1 }).success).toBe(false);
  });

  it("error envelopes carry a taxonomy code and no secrets", async () => {
    const ctx = {
      reddit: {
        getSubreddit: async () => {
          throw new RedditError({
            code: "SCOPE_MISSING",
            message: "Reddit denied the request",
            scope: "read",
            hint: "Enable the relevant gate and re-login.",
          });
        },
      },
      cache: { invalidateUserScoped: vi.fn() },
      audit: { record: vi.fn().mockResolvedValue(true) },
      safeguards: { check: vi.fn(), record: vi.fn() },
      requestScope: { requiredScopes: [] as string[] },
      logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as ToolContext;
    const server = new McpServer({ name: "t", version: "1" });
    const spec = ALL_TOOLS.find((t) => t.name === "reddit_get_subreddit")!;
    const [registered] = registerTools(server, [spec], ctx, {
      profile: "full",
      gates: { write: false, interactions: false, messages: false, mod: false },
      userAuthAvailable: true,
    });
    const result = (await registered!.handler({ subreddit: "test" } as never, {} as never)) as {
      isError?: boolean;
      _meta?: Record<string, unknown>;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    const serialized = JSON.stringify(result._meta);
    expect(serialized).toContain("SCOPE_MISSING");
    expect(serialized).not.toMatch(/secret|token|password|access[-_]?key/i);
    expect(result.content[0]!.text).not.toContain("secret");
  });
});
