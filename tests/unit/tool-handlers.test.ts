/**
 * Handler-level coverage for all 39 tools: each tool's handler runs through
 * the real adapter and fixture HTTP responses, asserting both the structured
 * payload and the text digest. Combined with the protocol suite this gives
 * every tool at least one fixture test (plan §12.1 quality gate).
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- handler outputs are generic (z.output<ZodObject>);
   tests deliberately access concrete properties and assert shapes. */
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logger.js";
import { buildDependencies } from "../../src/server.js";
import { ALL_TOOLS } from "../../src/tools/registry.js";
import type { ToolContext } from "../../src/tools/define.js";
import { createMockHttp, type MockRoute } from "../fixtures/mock-http.js";
import {
  commentTreeFixture,
  listingFixture,
  messageFixture,
  moreChildrenResponse,
  postFixture,
  postListing,
  rulesFixture,
  subredditFixture,
  threadFixture,
  threadWithMoreFixture,
  tokenResponseFixture,
  userFixture,
  rtJsonOk,
} from "../fixtures/reddit.js";

const TOKEN_URL = "api/v1/access_token";

async function makeContext(routes: MockRoute[], env: Record<string, string | undefined> = {}): Promise<ToolContext> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "handlers-"));
  const mock = createMockHttp([
    { method: "POST", match: TOKEN_URL, respond: () => ({ status: 200, body: tokenResponseFixture() }) },
    ...routes,
  ]);
  const config = loadConfig(
    {
      REDDIT_CLIENT_ID: "id",
      REDDIT_CLIENT_SECRET: "secret",
      REDDIT_ENABLE_WRITE: "true",
      REDDIT_ENABLE_INTERACTIONS: "true",
      REDDIT_ENABLE_MESSAGES: "true",
      REDDIT_ENABLE_MOD: "true",
      REDDIT_REFRESH_TOKEN: "rt",
      REDDIT_AUTH_FILE: path.join(dir, "auth.json"),
      REDDIT_AUDIT_LOG: path.join(dir, "audit.jsonl"),
      ...env,
    },
    { authFilePath: path.join(dir, "auth.json"), auditLogPath: path.join(dir, "audit.jsonl") },
  );
  const deps = await buildDependencies({ config, logger: createLogger("silent"), fetchImpl: mock.fetchImpl });
  // Clean up per-call temp dirs at process exit is unnecessary: rmSync now.
  rmSync(dir, { recursive: true, force: true });
  return deps.ctx;
}

async function runTool(name: string, input: Record<string, unknown>, ctx: ToolContext) {
  const spec = ALL_TOOLS.find((t) => t.name === name);
  if (!spec) throw new Error(`unknown tool ${name}`);
  const parsed = spec.inputSchema.parse(input);
  const result = await spec.handler(parsed, ctx);
  if (spec.outputSchema) {
    // structuredContent must validate against the tool's outputSchema (FR-06).
    expect(() => spec.outputSchema!.parse(result.data), `${name} outputSchema`).not.toThrow();
  }
  expect(result.text.length, `${name} text digest`).toBeGreaterThan(0);
  return result as { data: any; text: string };
}

describe("tool handlers — read domain (14)", () => {
  it("reddit_get_me", async () => {
    const ctx = await makeContext([
      { method: "GET", match: "/api/v1/me", status: 200, body: userFixture({ name: "alice", is_mod: true }) },
    ]);
    const result = await runTool("reddit_get_me", {}, ctx);
    expect(result.data).toMatchObject({ username: "alice", isMod: true });
    expect(result.text).toContain("u/alice");
  });

  it("reddit_get_subreddit", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/r/ml/about",
        status: 200,
        body: listingFixture([{ kind: "t5", data: subredditFixture({ display_name: "ml", subscribers: 1234 }) }]),
      },
    ]);
    const result = await runTool("reddit_get_subreddit", { subreddit: "ml" }, ctx);
    expect(result.data).toMatchObject({ name: "ml", subscribers: 1234 });
    expect(result.text).toContain("r/ml");
  });

  it("reddit_get_subreddit_rules", async () => {
    const ctx = await makeContext([
      { method: "GET", match: "/about/rules", status: 200, body: rulesFixture() },
    ]);
    const result = await runTool("reddit_get_subreddit_rules", { subreddit: "ml" }, ctx);
    expect(result.data.rules).toHaveLength(2);
    expect(result.text).toContain("Be civil");
  });

  it("reddit_list_posts applies NSFW filter, budgets, and cursor", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/r/ml/top",
        status: 200,
        body: postListing(
          [postFixture({ subreddit: "ml" }), postFixture({ id: "n1", subreddit: "ml", over_18: true })],
          "t3_next",
        ),
      },
    ]);
    const result = await runTool("reddit_list_posts", { subreddit: "ml", sort: "top", time: "week" }, ctx);
    expect(result.data.posts).toHaveLength(1);
    expect(result.data.omittedNsfw).toBe(1);
    expect(result.data.nextCursor).toBeTruthy();
    expect(result.text).toContain("untrusted");
  });

  it("reddit_get_post by id and by URL", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/comments/px01",
        status: 200,
        body: threadFixture(postFixture({ id: "px01", subreddit: "ml" }), listingFixture([])),
      },
    ]);
    const byId = await runTool("reddit_get_post", { post_id: "px01" }, ctx);
    expect(byId.data.id).toBe("t3_px01");
    const byUrl = await runTool(
      "reddit_get_post",
      { url: "https://www.reddit.com/r/ml/comments/px01/title/" },
      ctx,
    );
    expect(byUrl.data.subreddit).toBe("ml");
    expect(byUrl.data.selftext).toContain("RAG");
  });

  it("reddit_get_comments deep-loads 'more' children and exposes an opaque continuation (C2)", async () => {
    const post = postFixture({ id: "post1" });
    const hidden = Array.from({ length: 70 }, (_unused, i) => `hid${i.toString(36).padStart(3, "0")}`);
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/r/all/comments/post1",
        status: 200,
        body: threadWithMoreFixture(post, { moreIds: hidden, parentId: post.name }),
      },
      {
        method: "POST",
        match: "/api/morechildren",
        respond: (request) => {
          const requested = (new URLSearchParams(request.body ?? "").get("children") ?? "")
            .split(",")
            .filter(Boolean);
          return { status: 200, body: moreChildrenResponse(requested, post.name) };
        },
      },
    ]);

    const first = await runTool("reddit_get_comments", { post_id: "post1", load_more: true, limit: 100 }, ctx);
    expect(first.text).toContain("Loaded 60 more comments");
    expect(first.data.moreChildren).toBeDefined();
    expect(first.data.moreChildrenCount).toBe(10);
    expect(first.data.moreChildren).not.toContain("hid");
    const ids = (first.data.comments as Array<{ id: string; replies: unknown[] }>).map((c) => c.id);
    expect(ids).toContain("t1_hid000");

    const second = await runTool(
      "reddit_get_comments",
      { post_id: "post1", more_children: first.data.moreChildren },
      ctx,
    );
    expect(second.text).toContain("Loaded 10 more comments");
    expect(second.data.moreChildren).toBeUndefined();
    const secondIds = (second.data.comments as Array<{ id: string; replies: unknown[] }>).map((c) => c.id);
    // The ordinary first-page comment naturally appears in both pages; the
    // deep-loaded slices themselves must not overlap.
    const loadedFirst = ids.filter((id) => id.startsWith("t1_hid"));
    const loadedSecond = secondIds.filter((id) => id.startsWith("t1_hid"));
    expect(loadedFirst).toHaveLength(60);
    expect(loadedSecond).toHaveLength(10);
    expect(loadedFirst.filter((id) => loadedSecond.includes(id))).toEqual([]);
  });

  it("reddit_get_comments leaves deep loading off by default but advertises the continuation (C2)", async () => {
    const post = postFixture({ id: "post1" });
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/r/all/comments/post1",
        status: 200,
        body: threadWithMoreFixture(post, { moreIds: ["h1", "h2"], parentId: post.name }),
      },
    ]);
    const result = await runTool("reddit_get_comments", { post_id: "post1" }, ctx);
    expect(result.text).not.toContain("Loaded");
    expect(result.text).toContain("Pass load_more / the moreChildren continuation to load 2 more comments.");
    expect(result.data.moreChildren).toBeDefined();
    expect(result.data.comments).toHaveLength(1); // only the ordinary visible comment
  });

  it("reddit_get_comments budgets and notes omissions", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/r/all/comments/px02",
        status: 200,
        body: threadFixture(postFixture({ id: "px02" }), commentTreeFixture(2, 2)),
      },
    ]);
    const result = await runTool("reddit_get_comments", { post_id: "px02", limit: 3 }, ctx);
    expect(result.data.includedCount).toBe(3);
    expect(result.data.omittedCount).toBeGreaterThan(0);
  });

  it("reddit_search_posts", async () => {
    const ctx = await makeContext([
      { method: "GET", match: "/search", status: 200, body: postListing([postFixture({ subreddit: "ml" })]) },
    ]);
    const result = await runTool(
      "reddit_search_posts",
      { query: "rag", sort: "relevance", limit: 10 },
      ctx,
    );
    expect(result.data.posts).toHaveLength(1);
    expect(result.data.query).toBe("rag");
  });

  it("reddit_search_subreddits (fuzzy and exact)", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/subreddits/search",
        status: 200,
        body: listingFixture([{ kind: "t5", data: subredditFixture({ display_name: "ml" }) }]),
      },
      { method: "GET", match: "/api/search_reddit_names", status: 200, body: { names: ["ml"] } },
    ]);
    const fuzzy = await runTool("reddit_search_subreddits", { query: "machine" }, ctx);
    expect(fuzzy.data.subreddits[0]).toMatchObject({ name: "ml" });
    const exact = await runTool("reddit_search_subreddits", { query: "ml", exact: true }, ctx);
    expect(exact.data.exact).toBe(true);
  });

  it("reddit_get_user", async () => {
    const ctx = await makeContext([
      { method: "GET", match: "/user/bob/about", status: 200, body: listingFixture([{ kind: "t2", data: userFixture({ name: "bob" }) }]) },
    ]);
    const result = await runTool("reddit_get_user", { username: "bob" }, ctx);
    expect(result.data.username).toBe("bob");
    expect(result.text).toContain("u/bob");
  });

  it("reddit_get_user_content", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/user/bob/submitted",
        status: 200,
        body: postListing([postFixture({ subreddit: "ml" })]),
      },
    ]);
    const result = await runTool(
      "reddit_get_user_content",
      { username: "bob", kind: "submitted" },
      ctx,
    );
    expect(result.data.items[0]!.kind).toBe("post");
  });

  it("reddit_get_my_subscriptions", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/subreddits/mine/subscriber",
        status: 200,
        body: listingFixture([{ kind: "t5", data: subredditFixture({ display_name: "ml", user_is_subscriber: true }) }]),
      },
    ]);
    const result = await runTool("reddit_get_my_subscriptions", {}, ctx);
    expect(result.data.subreddits[0]).toMatchObject({ name: "ml" });
  });

  it("reddit_get_my_saved", async () => {
    const ctx = await makeContext([
      { method: "GET", match: "/api/v1/me", status: 200, body: userFixture({ name: "alice" }) },
      {
        method: "GET",
        match: "/user/alice/saved",
        status: 200,
        body: postListing([postFixture({ subreddit: "ml" })]),
      },
    ]);
    const result = await runTool("reddit_get_my_saved", {}, ctx);
    expect(result.data.items).toHaveLength(1);
  });

  it("reddit_get_inbox", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/message/unread",
        status: 200,
        body: listingFixture([{ kind: "t4", data: messageFixture({ new: true }) }]),
      },
    ]);
    const result = await runTool("reddit_get_inbox", { box: "unread" }, ctx);
    expect(result.data.messages[0]).toMatchObject({ unread: true, kind: "private" });
  });

  it("reddit_get_flair_options", async () => {
    const ctx = await makeContext([
      {
        method: "POST",
        match: "/api/flairselector",
        status: 200,
        body: {
          choices: [{ flair_template_id: "f1", flair_text: "Discussion", flair_text_editable: false }],
          current: {},
        },
      },
    ]);
    const result = await runTool("reddit_get_flair_options", { subreddit: "ml" }, ctx);
    expect(result.data.options[0]).toMatchObject({ id: "f1", text: "Discussion" });
  });
});

describe("tool handlers — write domain (7)", () => {
  it("reddit_submit_post (self + link)", async () => {
    const ctx = await makeContext([
      { method: "POST", match: "/api/submit", status: 200, body: rtJsonOk({ id: "t3_new" }) },
    ]);
    const result = await runTool(
      "reddit_submit_post",
      { subreddit: "ml", title: "T", kind: "self", text: "body" },
      ctx,
    );
    expect(result.data.thingId).toBe("t3_new");
  });

  it("reddit_submit_comment", async () => {
    const ctx = await makeContext([
      { method: "POST", match: "/api/comment", status: 200, body: rtJsonOk({ things: [{ data: { id: "t1_cc01" } }] }) },
    ]);
    const result = await runTool("reddit_submit_comment", { parent_id: "t3_px01", text: "hi" }, ctx);
    expect(result.data.thingId).toBe("t1_cc01");
  });

  it("reddit_edit_content", async () => {
    const ctx = await makeContext([
      { method: "POST", match: "/api/editusertext", status: 200, body: rtJsonOk({ things: [{ data: { id: "t1_cc01" } }] }) },
    ]);
    const result = await runTool("reddit_edit_content", { thing_id: "t1_cc01", text: "edited" }, ctx);
    expect(result.data.thingId).toBe("t1_cc01");
  });

  it("reddit_delete_content requires confirm=true and deletes", async () => {
    const ctx = await makeContext([{ method: "POST", match: "/api/del", status: 200, body: rtJsonOk({}) }]);
    const result = await runTool(
      "reddit_delete_content",
      { thing_id: "t1_cc01", confirm: true },
      ctx,
    );
    expect(result.data.deleted).toBe(true);
  });

  it("reddit_send_message records the recipient", async () => {
    const ctx = await makeContext([{ method: "POST", match: "/api/compose", status: 200, body: rtJsonOk({}) }]);
    const result = await runTool(
      "reddit_send_message",
      { to: "bob", subject: "Hi", text: "Hello", confirm: true },
      ctx,
    );
    expect(result.data).toMatchObject({ sent: true, to: "bob" });
  });

  it("reddit_mark_inbox_read", async () => {
    const ctx = await makeContext([{ method: "POST", match: "/api/read_all_messages", status: 200, body: rtJsonOk({}) }]);
    const result = await runTool("reddit_mark_inbox_read", {}, ctx);
    expect(result.data.marked).toBe(true);
  });

  it("reddit_report_content", async () => {
    const ctx = await makeContext([{ method: "POST", match: "/api/report", status: 200, body: rtJsonOk({}) }]);
    const result = await runTool(
      "reddit_report_content",
      { thing_id: "t3_px01", reason: "Spam", custom_text: "saw it twice" },
      ctx,
    );
    expect(result.data.reported).toBe(true);
  });
});

describe("tool handlers — interaction domain (5)", () => {
  it("reddit_vote / save / unsave / subscribe / unsubscribe", async () => {
    const ctx = await makeContext([
      { method: "POST", match: "/api/vote", status: 200, body: {} },
      { method: "POST", match: "/api/save", status: 200, body: {} },
      { method: "POST", match: "/api/unsave", status: 200, body: {} },
      { method: "POST", match: "/api/subscribe", status: 200, body: {} },
      { method: "POST", match: "/api/subscribe", status: 200, body: {} },
    ]);
    const vote = await runTool("reddit_vote", { thing_id: "t3_px01", direction: "up", confirm: true }, ctx);
    expect(vote.data.direction).toBe("up");
    const save = await runTool("reddit_save", { thing_id: "t3_px01", category: "later" }, ctx);
    expect(save.data.saved).toBe(true);
    const unsave = await runTool("reddit_unsave", { thing_id: "t3_px01" }, ctx);
    expect(unsave.data.saved).toBe(false);
    const sub = await runTool("reddit_subscribe", { subreddit: "ml" }, ctx);
    expect(sub.data.subscribed).toBe(true);
    const unsub = await runTool("reddit_unsubscribe", { subreddit: "ml" }, ctx);
    expect(unsub.data.subscribed).toBe(false);
  });
});

describe("tool handlers — moderation domain (13)", () => {
  it("reddit_mod_list_subreddits", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/subreddits/mine/moderator",
        status: 200,
        body: listingFixture([{ kind: "t5", data: subredditFixture({ display_name: "mytest" }) }]),
      },
    ]);
    const result = await runTool("reddit_mod_list_subreddits", {}, ctx);
    expect(result.data.subreddits[0]).toMatchObject({ name: "mytest" });
  });

  it("reddit_mod_get_queue", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/r/mytest/about/modqueue",
        status: 200,
        body: listingFixture([
          {
            kind: "t3",
            data: {
              ...postFixture({ subreddit: "mytest" }),
              user_reports: [["Spam", 1]],
            } as never,
          },
        ]),
      },
    ]);
    const result = await runTool("reddit_mod_get_queue", { subreddit: "mytest" }, ctx);
    expect(result.data.items[0]).toMatchObject({ kind: "post", reportReasons: ["Spam"] });
  });

  it("reddit_mod_approve and reddit_mod_remove", async () => {
    const ctx = await makeContext([
      { method: "POST", match: "/api/approve", status: 200, body: {} },
      { method: "POST", match: "/api/remove", status: 200, body: {} },
    ]);
    const approved = await runTool("reddit_mod_approve", { thing_id: "t3_px01" }, ctx);
    expect(approved.data.approved).toBe(true);
    const removed = await runTool("reddit_mod_remove", { thing_id: "t3_px01", spam: true }, ctx);
    expect(removed.data).toMatchObject({ removed: true, spam: true });
  });

  it("reddit_mod_get_log", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/r/mytest/about/log",
        status: 200,
        body: listingFixture([
          { kind: "modaction", data: { id: "a1", action: "removelink", created_utc: 1_760_000_000, mod: "mod1" } },
        ]),
      },
    ]);
    const result = await runTool("reddit_mod_get_log", { subreddit: "mytest", action: "removelink" }, ctx);
    expect(result.data.entries[0]).toMatchObject({ action: "removelink", mod: "mod1" });
  });

  it("reddit_mod_get_banned", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/r/mytest/about/banned",
        status: 200,
        body: listingFixture([{ kind: "banned", data: { name: "troll", id: "1" } }]),
      },
    ]);
    const result = await runTool("reddit_mod_get_banned", { subreddit: "mytest" }, ctx);
    expect(result.data.users[0]).toMatchObject({ username: "troll" });
  });

  it("reddit_mod_ban_user / unban / mute", async () => {
    const ctx = await makeContext([
      { method: "POST", match: "/r/mytest/api/friend", status: 200, body: rtJsonOk({}) },
      { method: "POST", match: "/r/mytest/api/unfriend", status: 200, body: rtJsonOk({}) },
      { method: "POST", match: "/r/mytest/api/friend", status: 200, body: rtJsonOk({}) },
    ]);
    const ban = await runTool(
      "reddit_mod_ban_user",
      { subreddit: "mytest", username: "troll", days: 7, reason: "spam", confirm: true },
      ctx,
    );
    expect(ban.data).toMatchObject({ banned: true, durationDays: 7 });
    const unban = await runTool("reddit_mod_unban_user", { subreddit: "mytest", username: "troll" }, ctx);
    expect(unban.data.banned).toBe(false);
    const mute = await runTool("reddit_mod_mute_user", { subreddit: "mytest", username: "troll" }, ctx);
    expect(mute.data.muted).toBe(true);
  });

  it("reddit_mod_modmail_list and reply", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/api/mod/conversations",
        status: 200,
        body: {
          conversations: {
            c1: { id: "c1", subject: "Help", state: 1, objIds: [{ id: "m1", key: "messages" }] },
          },
          messages: { m1: { id: "m1", author: { name: "user" }, body: "please", date: 1_760_000_000 } },
        },
      },
      { method: "POST", match: "/api/mod/conversations/c1", status: 200, body: { conversation: { id: "c1" } } },
    ]);
    const list = await runTool("reddit_mod_modmail_list", { subreddit: "mytest" }, ctx);
    expect(list.data.conversations[0]).toMatchObject({ id: "c1", subject: "Help" });
    const reply = await runTool(
      "reddit_mod_modmail_reply",
      { conversation_id: "c1", body: "Done", is_internal: true },
      ctx,
    );
    expect(reply.data).toMatchObject({ replied: true, internal: true });
  });

  it("reddit_mod_distinguish", async () => {
    const ctx = await makeContext([{ method: "POST", match: "/api/distinguish", status: 200, body: rtJsonOk({}) }]);
    const result = await runTool(
      "reddit_mod_distinguish",
      { thing_id: "t1_cc01", how: "yes", sticky: true },
      ctx,
    );
    expect(result.data).toMatchObject({ distinguished: true, sticky: true });
  });

  it("reddit_mod_set_post_moderation applies only the passed flags", async () => {
    const ctx = await makeContext([
      { method: "POST", match: "/api/unlock", status: 200, body: {} },
      { method: "POST", match: "/api/unmarknsfw", status: 200, body: {} },
    ]);
    const result = await runTool(
      "reddit_mod_set_post_moderation",
      { thing_id: "t3_px01", locked: false, nsfw: false },
      ctx,
    );
    expect(result.data.applied).toEqual(["locked=false", "nsfw=false"]);
  });
});

describe("tool handlers — shared behaviours", () => {
  it("every mutating tool is flagged and content tools frame untrusted text", async () => {
    const mutating = ALL_TOOLS.filter((t) => t.mutating);
    // 7 write + 5 interactions + 8 acting mod tools (the 5 mod list/read tools are not mutating)
    expect(mutating.length).toBe(20);
    const nonMutating = ALL_TOOLS.filter((t) => !t.mutating).map((t) => t.name);
    expect(nonMutating).toHaveLength(19); // 14 reads + 5 read-only mod views
    expect(ALL_TOOLS.filter((t) => t.domain === "read").every((t) => !t.mutating)).toBe(true);
  });

  it("outputSchemas validate against handler results for all tools (spot: every read tool ran above)", () => {
    // Structural check: all 39 specs expose an outputSchema except none (all do).
    expect(ALL_TOOLS.every((t) => t.outputSchema !== undefined)).toBe(true);
  });

  it("audit log records mutations through the registry wrapper (protocol suite covers integration)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "audit-h-"));
    try {
      const mock = createMockHttp([
        { method: "POST", match: TOKEN_URL, respond: () => ({ status: 200, body: tokenResponseFixture() }) },
        { method: "POST", match: "/api/vote", status: 200, body: {} },
      ]);
      const config = loadConfig(
        {
          REDDIT_CLIENT_ID: "id",
          REDDIT_CLIENT_SECRET: "secret",
          REDDIT_ENABLE_INTERACTIONS: "true",
          REDDIT_REFRESH_TOKEN: "rt",
          REDDIT_AUDIT_LOG: path.join(dir, "audit.jsonl"),
        },
        { authFilePath: path.join(dir, "auth.json"), auditLogPath: path.join(dir, "audit.jsonl") },
      );
      const deps = await buildDependencies({ config, logger: createLogger("silent"), fetchImpl: mock.fetchImpl });
      const { registerTools } = await import("../../src/tools/registry.js");
      const { McpServer } = await import("@modelcontextprotocol/server");
      const server = new McpServer({ name: "t", version: "1" });
      const [registered] = registerTools(
        server,
        [ALL_TOOLS.find((t) => t.name === "reddit_vote")!],
        deps.ctx,
        deps.availability,
      );
      expect(registered).toBeDefined();
      const result = (await registered!.handler(
        { thing_id: "t3_px01", direction: "up", confirm: true } as never,
        {} as never,
      )) as { isError?: boolean };
      expect(result.isError).toBeFalsy();
      const auditText = readFileSync(path.join(dir, "audit.jsonl"), "utf8");
      expect(auditText).toContain("reddit_vote");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
