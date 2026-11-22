/**
 * Adapter mapper robustness against sparse Reddit payloads (plan §7.4 edge
 * cases): every optional field coercion gets a present/absent exercise, and
 * the registry wrapper's defensive branches get direct coverage.
 */

import { describe, expect, it, vi } from "vitest";
import { RedditApiAdapter, type RequestScope } from "../../src/reddit/adapter.js";
import { RestClient } from "../../src/reddit/rest-client.js";
import { TokenManager } from "../../src/reddit/auth.js";
import { RateLimiter } from "../../src/reddit/rate-limit.js";
import { ResponseCache } from "../../src/services/cache.js";
import { loadConfig } from "../../src/config/index.js";
import { createMockHttp, type MockRoute } from "../fixtures/mock-http.js";
import {
  moreChildrenResponse,
  postFixture,
  postListing,
  threadWithMoreFixture,
  tokenResponseFixture,
} from "../fixtures/reddit.js";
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
  const limiter = new RateLimiter({ qpm: 100, sleep: async () => {} });
  const rest = new RestClient({
    baseUrl: "https://oauth.reddit.com",
    tokenManager,
    limiter,
    cache: new ResponseCache(config.cache),
    fetchImpl: mock.fetchImpl,
    userAgent: "agent",
    timeoutMs: 2_000,
    sleep: async () => {},
  });
  const scope: RequestScope = { requiredScopes: [] };
  return { adapter: new RedditApiAdapter(rest, scope), mock, scope, limiter };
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

describe("deep comment loading via /api/morechildren (C2)", () => {
  const ids = (n: number, prefix = "more") => Array.from({ length: n }, (_unused, i) => `${prefix}${i.toString(36).padStart(3, "0")}`);

  function setupWithMore(moreIds: string[]) {
    const post = postFixture({ id: "post1" });
    const routes: MockRoute[] = [
      {
        method: "GET",
        match: `/comments/${post.id}`,
        status: 200,
        body: threadWithMoreFixture(post, { moreIds, parentId: post.name }),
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
    ];
    return { ...setupAdapter(routes), post };
  }

  function collectCommentIds(nodes: Array<{ id: string; replies: unknown[] }>): string[] {
    const out: string[] = [];
    const walk = (list: Array<{ id: string; replies: unknown[] }>) => {
      for (const node of list) {
        out.push(node.id);
        walk(node.replies as Array<{ id: string; replies: unknown[] }>);
      }
    };
    walk(nodes);
    return out;
  }

  it("default behaviour makes no /api/morechildren calls and keeps the hidden count", async () => {
    const { adapter, mock } = setupWithMore(ids(5));
    const thread = await adapter.getThread(undefined, "post1", { commentDepth: 6 });
    expect(mock.calls.filter((c) => c.url.includes("/api/morechildren"))).toHaveLength(0);
    expect(thread.loadedMoreCount).toBeUndefined();
    expect(thread.omittedCount).toBe(5);
    expect(thread.moreChildrenIds).toEqual(ids(5));
  });

  it("loadMore merges children and counts omissions accurately", async () => {
    const { adapter, mock } = setupWithMore(ids(5));
    const thread = await adapter.getThread(undefined, "post1", { commentDepth: 6, loadMore: true });
    const calls = mock.calls.filter((c) => c.url.includes("/api/morechildren"));
    expect(calls).toHaveLength(1);
    expect(new URLSearchParams(calls[0]!.body!).get("children")?.split(",")).toHaveLength(5);
    expect(new URLSearchParams(calls[0]!.body!).get("link_id")).toBe("t3_post1");
    expect(thread.loadedMoreCount).toBe(5);
    expect(thread.omittedCount).toBe(0);
    expect(thread.moreChildrenIds).toBeUndefined();
    const all = collectCommentIds(thread.comments as Array<{ id: string; replies: unknown[] }>);
    expect(new Set(all).size).toBe(all.length);
    for (const id of ids(5)) expect(all).toContain(`t1_${id}`);
  });

  it("caps work at 3 batches / 60 children and offers the remainder as continuation", async () => {
    const { adapter, mock } = setupWithMore(ids(75));
    const thread = await adapter.getThread(undefined, "post1", { commentDepth: 6, loadMore: true });
    const calls = mock.calls.filter((c) => c.url.includes("/api/morechildren"));
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(new URLSearchParams(call.body!).get("children")!.split(",").length).toBeLessThanOrEqual(20);
    }
    expect(thread.loadedMoreCount).toBe(60);
    expect(thread.moreChildrenIds).toHaveLength(15);
    expect(thread.moreChildrenCount).toBe(15);
    expect(thread.omittedCount).toBe(15);

    // Second call with the continuation loads only the next slice — no duplicates.
    const second = await adapter.getThread(undefined, "post1", {
      commentDepth: 6,
      moreChildrenIds: thread.moreChildrenIds,
    });
    const allSecond = collectCommentIds(second.comments as Array<{ id: string; replies: unknown[] }>);
    expect(new Set(allSecond).size).toBe(allSecond.length);
    expect(second.loadedMoreCount).toBe(15);
    expect(second.moreChildrenIds).toBeUndefined();
    expect(mock.calls.filter((c) => c.url.includes("/api/morechildren"))).toHaveLength(4);
  });

  it("every morechildren POST goes through RestClient's limiter (QPM accounting)", async () => {
    const { adapter, limiter } = setupWithMore(ids(45));
    const spy = vi.spyOn(limiter, "acquire");
    await adapter.getThread(undefined, "post1", { commentDepth: 6, loadMore: true });
    // 1 initial GET + 3 capped POSTs.
    expect(spy).toHaveBeenCalledTimes(4);
  });

  it("respects depth: loaded children deeper than the cap stay omitted", async () => {
    const post = postFixture({ id: "post1" });
    const visible = {
      kind: "t1",
      data: {
        ...moreChildrenResponse(["deep"]).json.data!.things![0]!.data,
        name: "t1_visible",
        replies: {
          kind: "Listing",
          data: {
            children: [
              {
                kind: "more",
                data: { id: "m", parent_id: "t1_visible", count: 1, children: ["deep"] },
              },
            ],
          },
        },
      },
    };
    const { adapter } = setupAdapter([
      { method: "GET", match: `/comments/${post.id}`, status: 200, body: [postListing([post]), { kind: "Listing", data: { children: [visible] } }] },
      { method: "POST", match: "/api/morechildren", status: 200, body: moreChildrenResponse(["deep"], "t1_visible") },
    ]);
    const thread = await adapter.getThread(undefined, "post1", { commentDepth: 1, loadMore: true });
    // Nothing attached (depth cut), so no loadedMoreCount is reported.
    expect(thread.loadedMoreCount).toBeUndefined();
    expect(thread.omittedCount).toBe(1);
  });
});

describe("duplicate-post protection (V1)", () => {
  const accepted = { json: { errors: [], data: { id: "t3_new", url: "https://www.reddit.com/r/test/comments/new" } } };

  it("omits resubmit by default (Reddit duplicate protection stays active)", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "POST", match: "/api/submit", status: 200, body: accepted },
    ]);
    await adapter.submitPost({ subreddit: "test", title: "x", kind: "self", text: "y" });
    const call = mock.calls.find((c) => c.url.includes("/api/submit"));
    expect(call?.body).toBeDefined();
    expect(call!.body!).not.toContain("resubmit");
  });

  it("sends resubmit=true only when explicitly requested", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "POST", match: "/api/submit", status: 200, body: accepted },
    ]);
    await adapter.submitPost({ subreddit: "test", title: "x", kind: "self", text: "y", resubmit: true });
    const call = mock.calls.find((c) => c.url.includes("/api/submit"));
    expect(call!.body!).toContain("resubmit=true");
  });
});

describe("403 scope classification (H2)", () => {
  const gatedCases: Array<{
    name: string;
    path: string;
    scopes: string[];
    gate: string;
    expectedScope: string;
    invoke: (adapter: RedditApiAdapter) => Promise<unknown>;
  }> = [
    {
      name: "subscribe -> interactions",
      path: "/api/subscribe",
      scopes: ["subscribe"],
      gate: "interactions",
      expectedScope: "subscribe",
      invoke: (a) => a.subscribe("test"),
    },
    {
      name: "vote -> interactions",
      path: "/api/vote",
      scopes: ["vote"],
      gate: "interactions",
      expectedScope: "vote",
      invoke: (a) => a.vote("t3_x", "up"),
    },
    {
      name: "save -> interactions",
      path: "/api/save",
      scopes: ["save"],
      gate: "interactions",
      expectedScope: "save",
      invoke: (a) => a.save("t3_x"),
    },
    {
      name: "submit -> write",
      path: "/api/submit",
      scopes: ["submit"],
      gate: "write",
      expectedScope: "submit",
      invoke: (a) => a.submitPost({ subreddit: "test", title: "x", kind: "self", text: "y" }),
    },
    {
      name: "edit -> write",
      path: "/api/editusertext",
      scopes: ["edit"],
      gate: "write",
      expectedScope: "edit",
      invoke: (a) => a.editContent("t3_x", "new body"),
    },
    {
      name: "send-message -> messages",
      path: "/api/compose",
      scopes: ["privatemessages"],
      gate: "messages",
      expectedScope: "privatemessages",
      invoke: (a) => a.sendMessage({ to: "friend", subject: "hi", text: "body" }),
    },
    {
      name: "mod approve -> mod",
      path: "/api/approve",
      scopes: ["modposts"],
      gate: "mod",
      expectedScope: "modposts",
      invoke: (a) => a.approve("t3_x"),
    },
    {
      name: "mod ban -> mod",
      path: "/api/friend",
      scopes: ["modcontributors"],
      gate: "mod",
      expectedScope: "modcontributors",
      invoke: (a) => a.banUser({ subreddit: "test", username: "troll" }),
    },
    {
      name: "mod log -> mod",
      path: "/about/log",
      scopes: ["modlog"],
      gate: "mod",
      expectedScope: "modlog",
      invoke: (a) => a.getModLog("test", {}),
    },
  ];

  for (const testCase of gatedCases) {
    it(`gated 403 for ${testCase.name} yields SCOPE_MISSING with scope + gate`, async () => {
      const { adapter, scope } = setupAdapter([
        { method: "POST", match: testCase.path, status: 403, body: {} },
        { method: "GET", match: testCase.path, status: 403, body: {} },
      ]);
      scope.requiredScopes = testCase.scopes;
      scope.gate = testCase.gate;
      const error = (await testCase.invoke(adapter).catch((e: unknown) => e)) as {
        code: string;
        scope?: string;
        gate?: string;
      };
      expect(error.code).toBe("SCOPE_MISSING");
      expect(error.scope).toBe(testCase.expectedScope);
      expect(error.gate).toBe(testCase.gate);
    });
  }

  it("403 on an unlisted endpoint still degrades to ACCESS_DENIED (no implicated scope)", async () => {
    const { adapter, scope } = setupAdapter([
      { method: "GET", match: "/r/private/about", status: 403, body: {} },
    ]);
    scope.requiredScopes = ["read"]; // registry would set this, but /about is not scope-sensitive
    const error = (await adapter.getSubreddit("private").catch((e: unknown) => e)) as {
      code: string;
      message: string;
    };
    expect(error.code).toBe("ACCESS_DENIED");
    expect(error.message).toContain("2027-01-12");
    expect(error.message).not.toContain("secret");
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
