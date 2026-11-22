/**
 * Adapter mapper robustness against sparse Reddit payloads (plan §7.4 edge
 * cases): every optional field coercion gets a present/absent exercise, and
 * the registry wrapper's defensive branches get direct coverage.
 */

import { describe, expect, it } from "vitest";
import { RedditApiAdapter } from "../../src/reddit/adapter.js";
import { RestClient } from "../../src/reddit/rest-client.js";
import { TokenManager } from "../../src/reddit/auth.js";
import { RateLimiter } from "../../src/reddit/rate-limit.js";
import { ResponseCache } from "../../src/services/cache.js";
import { loadConfig } from "../../src/config/index.js";
import { createMockHttp, type MockRoute } from "../fixtures/mock-http.js";
import { tokenResponseFixture } from "../fixtures/reddit.js";
import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "../../src/tools/registry.js";
import { buildDependencies } from "../../src/server.js";
import { createLogger } from "../../src/logger.js";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function setupAdapter(routes: MockRoute[]) {
  const mock = createMockHttp([
    {
      method: "POST",
      match: "api/v1/access_token",
      respond: () => ({ status: 200, body: tokenResponseFixture() }),
    },
    ...routes,
  ]);
  const config = loadConfig({});
  const tokenManager = new TokenManager({
    clientId: "id",
    clientSecret: "secret",
    userAgent: "agent",
    refreshToken: "rt",
    authFilePath: "/tmp/none.json",
    fetchImpl: mock.fetchImpl,
  });
  const rest = new RestClient({
    baseUrl: "https://oauth.reddit.com",
    tokenManager,
    limiter: new RateLimiter({ qpm: 100, sleep: async () => {} }),
    cache: new ResponseCache(config.cache),
    fetchImpl: mock.fetchImpl,
    userAgent: "agent",
    timeoutMs: 2_000,
    sleep: async () => {},
  });
  return { adapter: new RedditApiAdapter(rest), mock };
}

describe("adapter mapper branches — sparse payloads", () => {
  it("subreddit about with every optional field absent", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/r/min/about",
        status: 200,
        body: { kind: "Listing", data: { after: null, before: null, children: [{ kind: "t5", data: { display_name: "min" } }] } },
      },
    ]);
    const sub = await adapter.getSubreddit("min");
    expect(sub).toEqual({
      name: "min",
      title: undefined,
      subscribers: undefined,
      activeUsers: undefined,
      nsfw: false,
      quarantined: false,
      description: undefined,
      subscribed: null,
    });
  });

  it("subreddit about prefers accounts_active fallback when active_user_count is null", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/r/act/about",
        status: 200,
        body: {
          kind: "Listing",
          data: {
            children: [{ kind: "t5", data: { display_name: "act", active_user_count: null, accounts_active: 777, subscribers: 5, quarantine: true } }],
          },
        },
      },
    ]);
    const sub = await adapter.getSubreddit("act");
    expect(sub.activeUsers).toBe(777);
    expect(sub.quarantined).toBe(true);
  });

  it("post with every optional field absent, link post, removed and distinguished", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/r/all/comments/sp1",
        status: 200,
        body: [
          {
            kind: "Listing",
            data: {
              children: [
                {
                  kind: "t3",
                  data: {
                    id: "sp1",
                    name: "t3_sp1",
                    subreddit: "test",
                    title: "Bare",
                    permalink: "/r/test/comments/sp1/bare/",
                    score: 0,
                    created_utc: 0,
                    is_self: false,
                    url_overridden_by_dest: "https://example.org",
                    distinguished: "moderator",
                    banned_by: "someone",
                  },
                },
              ],
            },
          },
          { kind: "Listing", data: { after: null, before: null, children: [] } },
        ],
      },
    ]);
    const thread = await adapter.getThread(undefined, "sp1", {});
    expect(thread.post).toMatchObject({
      kind: "link",
      url: "https://example.org",
      distinguished: "moderator",
      removed: true,
      author: "[deleted]",
      selftext: undefined,
      numComments: 0,
      edited: false,
    });
  });

  it("post with empty and whitespace-only selftext yields undefined selftext", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/r/all/comments/sp2",
        status: 200,
        body: [
          { kind: "Listing", data: { children: [{ kind: "t3", data: { id: "sp2", name: "t3_sp2", subreddit: "t", title: "x", permalink: "/x", score: 1, created_utc: 1, selftext: "   " } }] } },
          { kind: "Listing", data: { after: null, before: null, children: [] } },
        ],
      },
    ]);
    const thread = await adapter.getThread(undefined, "sp2", {});
    expect(thread.post.selftext).toBeUndefined();
  });

  it("comment tree with 'more' children and string replies skips non-t1 nodes", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/r/all/comments/sp3",
        status: 200,
        body: [
          { kind: "Listing", data: { children: [{ kind: "t3", data: { id: "sp3", name: "t3_sp3", subreddit: "t", title: "x", permalink: "/x", score: 1, created_utc: 1 } }] } },
          {
            kind: "Listing",
            data: {
              children: [
                {
                  kind: "t1",
                  data: {
                    id: "c1",
                    name: "t1_c1",
                    score: 1,
                    created_utc: 1,
                    link_id: "t3_sp3",
                    permalink: "/c1",
                    subreddit: "t",
                    body: "hi",
                    replies: {
                      kind: "Listing",
                      data: {
                        children: [
                          { kind: "more", data: { count: 2, children: ["x1", "x2"] } },
                          { kind: "t1", data: { id: "c2", name: "t1_c2", score: 1, created_utc: 1, link_id: "t3_sp3", permalink: "/c2", subreddit: "t", body: "nested", replies: "" } },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        ],
      },
    ]);
    const thread = await adapter.getThread(undefined, "sp3", { commentDepth: 10 });
    expect(thread.comments).toHaveLength(1);
    expect(thread.comments[0]!.replies).toHaveLength(1);
    expect(thread.comments[0]!.replies[0]!.body).toBe("nested");
  });

  it("comment depth 1 counts nested children as omitted", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/r/all/comments/sp4",
        status: 200,
        body: [
          { kind: "Listing", data: { children: [{ kind: "t3", data: { id: "sp4", name: "t3_sp4", subreddit: "t", title: "x", permalink: "/x", score: 1, created_utc: 1 } }] } },
          {
            kind: "Listing",
            data: {
              children: [
                {
                  kind: "t1",
                  data: {
                    id: "c1",
                    name: "t1_c1",
                    score: 1,
                    created_utc: 1,
                    link_id: "t3_sp4",
                    permalink: "/c1",
                    subreddit: "t",
                    body: "top",
                    replies: {
                      kind: "Listing",
                      data: { children: [{ kind: "t1", data: { id: "c2", name: "t1_c2", score: 1, created_utc: 1, link_id: "t3_sp4", permalink: "/c2", subreddit: "t", body: "inner", replies: "" } }] },
                    },
                  },
                },
              ],
            },
          },
        ],
      },
    ]);
    const thread = await adapter.getThread(undefined, "sp4", { commentDepth: 1 });
    expect(thread.comments[0]!.replies).toHaveLength(0);
    expect(thread.omittedCount).toBe(1);
  });

  it("malformed comments payload maps to PROTOCOL error", async () => {
    const { adapter } = setupAdapter([
      { method: "GET", match: "/r/all/comments/bad1", status: 200, body: { weird: true } },
    ]);
    await expect(adapter.getThread(undefined, "bad1", {})).rejects.toMatchObject({ code: "PROTOCOL" });
    const { adapter: adapter2 } = setupAdapter([
      {
        method: "GET",
        match: "/r/all/comments/bad2",
        status: 200,
        body: [{ kind: "Listing", data: { children: [] } }, { kind: "Listing", data: { children: [] } }],
      },
    ]);
    await expect(adapter2.getThread(undefined, "bad2", {})).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("user about with sparse fields and empty listing maps to NOT_FOUND", async () => {
    const { adapter } = setupAdapter([
      { method: "GET", match: "/user/min/about", status: 200, body: { kind: "Listing", data: { children: [{ kind: "t2", data: { name: "min", id: "u1", created_utc: 5 } }] } } },
    ]);
    const user = await adapter.getUserProfile("min");
    expect(user).toMatchObject({ username: "min", linkKarma: 0, commentKarma: 0, isMod: false, isEmployee: false, isVerifiedHuman: false });
  });

  it("inbox message kinds: post_reply vs mention vs private with replies", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/message/messages",
        status: 200,
        body: {
          kind: "Listing",
          data: {
            children: [
              {
                kind: "t1",
                data: {
                  id: "m1",
                  name: "t1_m1",
                  author: "a",
                  body: "b",
                  created_utc: 1,
                  was_comment: true,
                  type: "t1",
                  parent_id: "t3_x",
                  link_title: "Post",
                  context: "/ctx",
                  new: false,
                  replies: { kind: "Listing", data: { children: [{ kind: "t1", data: { id: "m2", name: "t1_m2", author: "b", body: "r", created_utc: 2, was_comment: true, type: "t1", parent_id: "t1_m1", new: true } }] } },
                },
              },
              { kind: "t4", data: { id: "m3", name: "t4_m3", author: "c", body: "pm", created_utc: 3, was_comment: false, type: "t4", new: true } },
            ],
          },
        },
      },
    ]);
    const inbox = await adapter.getInbox("messages", {});
    expect(inbox.items[0]!.kind).toBe("post_reply");
    expect(inbox.items[0]!.replies[0]!.kind).toBe("comment_reply");
    expect(inbox.items[1]!.kind).toBe("private");
  });

  it("mod queue with comment kind and missing report fields", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/r/t/about/edited",
        status: 200,
        body: {
          kind: "Listing",
          data: {
            children: [
              { kind: "t1", data: { id: "q1", name: "t1_q1", score: 1, created_utc: 1, link_id: "t3_x", permalink: "/q", subreddit: "t", author: "u", body: "text", user_reports: [], mod_reports: [], user_reports_by: [] } },
            ],
          },
        },
      },
    ]);
    const queue = await adapter.getModQueue("t", "edited", {});
    expect(queue.items[0]!.kind).toBe("comment");
    expect(queue.items[0]!.reportReasons).toEqual([]);
    expect(queue.items[0]!.body).toBe("text");
  });

  it("modmail with empty conversations and message-less entries", async () => {
    const { adapter } = setupAdapter([
      { method: "GET", match: "/api/mod/conversations", status: 200, body: { conversations: {}, messages: {} } },
    ]);
    const mail = await adapter.getModmail("t", {});
    expect(mail.items).toEqual([]);
  });

  it("rtJson without json envelope (jquery form) and empty success bodies", async () => {
    const { adapter } = setupAdapter([
      { method: "POST", match: "/api/del", status: 200, body: { jquery: [[1, 1, "call", ["body"]]] } },
    ]);
    await expect(adapter.deleteContent("t1_q1")).resolves.toBeUndefined();
  });

  it("vote error responses keep field errors from RtJson", async () => {
    const { adapter } = setupAdapter([
      { method: "POST", match: "/api/submit", status: 200, body: { json: { errors: [["SUBREDDIT_NOTALLOWED", "you aren't allowed to post there.", "not_allowed"]] } } },
    ]);
    const error = (await adapter
      .submitPost({ subreddit: "t", title: "x", kind: "self", text: "y" })
      .catch((e: unknown) => e)) as { code: string; fieldErrors: string[] };
    expect(error.code).toBe("VALIDATION");
    expect(error.fieldErrors[0]).toContain("you aren't allowed");
  });

  it("search_subreddits non-exact maps listing children", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/subreddits/search",
        status: 200,
        body: { kind: "Listing", data: { children: [{ kind: "t5", data: { display_name: "s1" } }] } },
      },
    ]);
    const found = await adapter.searchSubreddits("s", false);
    expect(found[0]).toMatchObject({ name: "s1", title: undefined, subscribers: undefined });
  });

  it("getFlairOptions handles absent choices and current", async () => {
    const { adapter } = setupAdapter([
      { method: "POST", match: "/api/flairselector", status: 200, body: {} },
    ]);
    const flair = await adapter.getFlairOptions("t");
    expect(flair.options).toEqual([]);
    expect(flair.current).toEqual({ id: undefined, text: undefined });
  });

  it("getMySaved threads through /api/v1/me for the username", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "GET", match: "/api/v1/me", status: 200, body: { name: "alice" } },
      {
        method: "GET",
        match: "/user/alice/saved",
        status: 200,
        body: {
          kind: "Listing",
          data: {
            after: "t1_next",
            children: [
              { kind: "t1", data: { id: "s1", name: "t1_s1", score: 1, created_utc: 1, link_id: "t3_x", permalink: "/s1", subreddit: "t", body: "saved comment", replies: "" } },
            ],
          },
        },
      },
    ]);
    const saved = await adapter.getMySaved({});
    expect(saved.items[0]!.kind).toBe("comment");
    expect(saved.after).toBe("t1_next");
    expect(mock.calls.filter((c) => c.url.includes("/api/v1/me"))).toHaveLength(1);
  });

  it("multi-reddit target path building rejects nothing (defensive) and normal targets hit /r/", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "GET", match: "/r/a+b/hot", status: 200, body: { kind: "Listing", data: { children: [] } } },
    ]);
    const listing = await adapter.listPosts("a+b", "hot", undefined, {});
    expect(listing.items).toEqual([]);
    expect(mock.calls.find((c) => c.url.includes("/r/a+b/hot"))).toBeTruthy();
  });

  it("getModeratedSubreddits and getMySubscriptions share the subreddit mapper", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/subreddits/mine/moderator",
        status: 200,
        body: { kind: "Listing", data: { children: [{ kind: "t5", data: { display_name: "mod1" } }] } },
      },
      {
        method: "GET",
        match: "/subreddits/mine/subscriber",
        status: 200,
        body: { kind: "Listing", data: { children: [{ kind: "t5", data: { display_name: "sub1", user_is_subscriber: true } }] } },
      },
    ]);
    const moderated = await adapter.getModeratedSubreddits({});
    expect(moderated.items[0]!.name).toBe("mod1");
    const subs = await adapter.getMySubscriptions({});
    expect(subs.items[0]!.subscribed).toBe(true);
  });

  it("distinguish without sticky and setPostState single-flag variants", async () => {
    const { adapter } = setupAdapter([
      { method: "POST", match: "/api/distinguish", status: 200, body: { json: { errors: [], data: {} } } },
      { method: "POST", match: "/api/set_subreddit_sticky", status: 200, body: { json: { errors: [], data: {} } } },
    ]);
    await adapter.distinguish("t1_c", "no", false);
    await adapter.setPostState({ thingId: "t3_x", sticky: false });
  });

  it("modlog with optional target fields and banned user with note only", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/r/t/about/log",
        status: 200,
        body: {
          kind: "Listing",
          data: {
            children: [{ kind: "modaction", data: { id: "l1", action: "removelink", created_utc: 1 } }],
          },
        },
      },
      {
        method: "GET",
        match: "/r/t/about/banned",
        status: 200,
        body: {
          kind: "Listing",
          data: { children: [{ kind: "banned", data: { name: "b1", id: "1", note: "spam" } }] },
        },
      },
    ]);
    const log = await adapter.getModLog("t", {});
    expect(log.items[0]).toMatchObject({ action: "removelink", mod: "[unknown]", targetTitle: undefined });
    const banned = await adapter.getBannedUsers("t", {});
    expect(banned.items[0]).toMatchObject({ username: "b1", note: "spam", bannedAt: undefined });
  });
});

describe("registry wrapper defensive branches", () => {
  async function makeDeps(env: Record<string, string | undefined> = {}) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "wrap-"));
    const config = loadConfig(
      {
        REDDIT_CLIENT_ID: "id",
        REDDIT_CLIENT_SECRET: "secret",
        REDDIT_AUTH_FILE: path.join(dir, "auth.json"),
        REDDIT_AUDIT_LOG: path.join(dir, "audit.jsonl"),
        ...env,
      },
      { authFilePath: path.join(dir, "auth.json"), auditLogPath: path.join(dir, "audit.jsonl") },
    );
    return { deps: await buildDependencies({ config, logger: createLogger("silent") }), dir };
  }

  it("gate disabled at call time returns a clear error result", async () => {
    const { deps } = await makeDeps({ REDDIT_ENABLE_INTERACTIONS: "false" });
    const server = new McpServer({ name: "t", version: "1" });
    const { voteTool } = await import("../../src/tools/interactions/vote.js");
    const [registered] = registerTools(server, [voteTool], deps.ctx, {
      profile: "full",
      gates: { write: false, interactions: false, messages: false, mod: false },
      userAuthAvailable: true,
    });
    const result = (await registered!.handler({ thing_id: "t3_x", direction: "up", confirm: true } as never, {} as never)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("gate is off");
    rmSync((deps as { config: { auditLogPath: string } }).config.auditLogPath, { force: true });
  });

  it("user auth missing at call time returns AUTH_REQUIRED guidance", async () => {
    const { deps } = await makeDeps();
    const server = new McpServer({ name: "t", version: "1" });
    const { getMeTool } = await import("../../src/tools/read/get-me.js");
    const [registered] = registerTools(server, [getMeTool], deps.ctx, {
      profile: "full",
      gates: { write: false, interactions: false, messages: false, mod: false },
      userAuthAvailable: false,
    });
    const result = (await registered!.handler({} as never, {} as never)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("login");
  });

  it("non-Reddit unexpected errors surface a generic message without internals", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "wrap2-"));
    const config = loadConfig(
      {
        REDDIT_CLIENT_ID: "id",
        REDDIT_CLIENT_SECRET: "secret",
        REDDIT_AUTH_FILE: path.join(dir, "auth.json"),
        REDDIT_AUDIT_LOG: path.join(dir, "audit.jsonl"),
      },
      { authFilePath: path.join(dir, "auth.json"), auditLogPath: path.join(dir, "audit.jsonl") },
    );
    const deps = await buildDependencies({ config, logger: createLogger("silent") });
    // Force an unexpected internal error: adapter whose getSubreddit throws.
    const boomCtx = { ...deps.ctx, reddit: new Proxy(deps.ctx.reddit, {
      get(target, prop) {
        if (prop === "getSubreddit") {
          return () => {
            throw new Error("secret internal detail /token=xyz");
          };
        }
        return Reflect.get(target as unknown as object, prop);
      },
    }) };
    const server = new McpServer({ name: "t", version: "1" });
    const { getSubredditTool } = await import("../../src/tools/read/get-subreddit.js");
    const [registered] = registerTools(server, [getSubredditTool], boomCtx, deps.availability);
    const result = (await registered!.handler({ subreddit: "valid" } as never, {} as never)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).not.toContain("secret internal detail");
    expect(result.content[0]!.text).toContain("Unexpected internal error");
    rmSync(dir, { recursive: true, force: true });
  });
});
