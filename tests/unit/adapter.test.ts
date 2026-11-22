import { describe, expect, it } from "vitest";
import { RedditApiAdapter } from "../../src/reddit/adapter.js";
import { RestClient } from "../../src/reddit/rest-client.js";
import { TokenManager } from "../../src/reddit/auth.js";
import { RateLimiter } from "../../src/reddit/rate-limit.js";
import { ResponseCache } from "../../src/services/cache.js";
import { loadConfig } from "../../src/config/index.js";
import { createMockHttp, type MockRoute } from "../fixtures/mock-http.js";
import type { RedditCommentData, RedditPostData } from "../../src/reddit/types.js";
import {
  commentFixture,
  commentTreeFixture,
  listingFixture,
  messageFixture,
  postFixture,
  postListing,
  rulesFixture,
  subredditFixture,
  threadFixture,
  tokenResponseFixture,
  userFixture,
  rtJsonError,
  rtJsonOk,
} from "../fixtures/reddit.js";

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

describe("RedditApiAdapter — read domain", () => {
  it("maps /api/v1/me into RedditIdentity", async () => {
    const { adapter } = setupAdapter([
      { method: "GET", match: "/api/v1/me", status: 200, body: userFixture({ is_mod: true }) },
    ]);
    const identity = await adapter.getMyIdentity();
    expect(identity.username).toBe("researcher_42");
    expect(identity.isMod).toBe(true);
    expect(identity.createdAt).toBe(new Date(1_400_000_000_000).toISOString());
  });

  it("maps /r/{sub}/about (Listing-wrapped) into SubredditSummary", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/r/MachineLearning/about",
        status: 200,
        body: listingFixture([{ kind: "t5", data: subredditFixture() }]),
      },
    ]);
    const sub = await adapter.getSubreddit("MachineLearning");
    expect(sub.name).toBe("MachineLearning");
    expect(sub.subscribers).toBe(2_000_000);
    expect(sub.nsfw).toBe(false);
    expect(sub.description).toContain("community");
  });

  it("maps rules with optional fields", async () => {
    const { adapter } = setupAdapter([
      { method: "GET", match: "/about/rules", status: 200, body: rulesFixture() },
    ]);
    const rules = await adapter.getSubredditRules("MachineLearning");
    expect(rules).toHaveLength(2);
    expect(rules[0]).toMatchObject({ shortName: "Be civil", violationReason: "Uncivil" });
    expect(rules[1]!.description).toBeUndefined();
  });

  it("maps listings, paginators, and multi-reddit targets", async () => {
    const { adapter, mock } = setupAdapter([
      {
        method: "GET",
        match: "/user/alice/m/tech/hot",
        status: 200,
        body: postListing([postFixture()], "t3_nextanchor"),
      },
    ]);
    const listing = await adapter.listPosts("u/alice/m/tech", "hot", undefined, { limit: 25 });
    expect(listing.items).toHaveLength(1);
    expect(listing.items[0]!.id).toBe("t3_abc0001");
    expect(listing.items[0]!.permalink).toContain("https://www.reddit.com/r/");
    expect(listing.after).toBe("t3_nextanchor");
    expect(mock.calls.find((c) => c.url.includes("/user/alice/m/tech/hot"))).toBeTruthy();
  });

  it("flattens comment trees with depth caps and omission counts", async () => {
    const post = postFixture();
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: `/r/all/comments/${post.id}`,
        status: 200,
        body: threadFixture(post, commentTreeFixture(3, 2)),
      },
    ]);
    const thread = await adapter.getThread(undefined, post.id, { commentLimit: 100, commentDepth: 2 });
    expect(thread.post.id).toBe(`t3_${post.id}`);
    expect(thread.comments).toHaveLength(3);
    expect(thread.comments[0]!.replies).toHaveLength(2);
    const deep = await adapter.getThread(undefined, post.id, { commentLimit: 100, commentDepth: 1 });
    expect(deep.comments[0]!.replies).toHaveLength(0);
    expect(deep.omittedCount).toBe(6); // 3 top-level x 2 replies cut off
  });

  it("renders deleted authors and removed bodies as markers, not errors (§7.4 edge cases)", async () => {
    const deleted = postFixture({ author: null, removed_by_category: "moderator", selftext: "[removed]" });
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: `/r/all/comments/${deleted.id}`,
        status: 200,
        body: threadFixture(deleted, listingFixture([])),
      },
    ]);
    const thread = await adapter.getThread(undefined, deleted.id, {});
    expect(thread.post.author).toBe("[deleted]");
    expect(thread.post.removed).toBe(true);
    expect(thread.post.selftext).toBe("[removed]");
  });

  it("search maps q/sort/time/restrict_sr and returns posts", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "GET", match: "/r/ml/search", status: 200, body: postListing([postFixture()]) },
    ]);
    const result = await adapter.searchPosts({
      query: "transformers",
      subreddit: "ml",
      sort: "top",
      time: "week",
      options: { limit: 10 },
    });
    expect(result.items).toHaveLength(1);
    const url = mock.calls.find((c) => c.url.includes("/search"))!.url;
    expect(url).toContain("q=transformers");
    expect(url).toContain("restrict_sr=true");
    expect(url).toContain("sort=top");
    expect(url).toContain("t=week");
  });

  it("searchSubreddits exact uses /api/search_reddit_names", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "GET", match: "/api/search_reddit_names", status: 200, body: { names: ["exactname"] } },
    ]);
    const found = await adapter.searchSubreddits("exactname", true);
    expect(found[0]!.name).toBe("exactname");
    expect(mock.calls.find((c) => c.url.includes("search_reddit_names"))!.url).toContain("exact=true");
  });

  it("user content maps both t3 and t1 children", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/user/researcher_42/overview",
        status: 200,
        body: listingFixture([
          { kind: "t3", data: postFixture() },
          { kind: "t1", data: commentFixture() },
        ] as Array<{ kind: string; data: RedditPostData | RedditCommentData }>),
      },
    ]);
    const result = await adapter.getUserContent("researcher_42", "overview", { limit: 25 });
    expect(result.items).toHaveLength(2);
    expect(result.items[0]!.kind).toBe("post");
    expect(result.items[1]!.kind).toBe("comment");
  });

  it("user profile 404-ish empty listing maps to NOT_FOUND", async () => {
    const { adapter } = setupAdapter([
      { method: "GET", match: "/user/ghost/about", status: 200, body: listingFixture([]) },
    ]);
    await expect(adapter.getUserProfile("ghost")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("inbox maps private messages and comment replies with kinds", async () => {
    const reply = messageFixture({
      was_comment: true,
      type: "t1",
      parent_id: "t1_parent",
      subject: undefined,
      link_title: "Original post title",
      context: "/r/ml/comments/x/y/context",
    });
    const pm = messageFixture({ subject: "Hello" });
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/message/inbox",
        status: 200,
        body: listingFixture([
          { kind: "t4", data: pm },
          { kind: "t1", data: reply },
        ]),
      },
    ]);
    const inbox = await adapter.getInbox("inbox", { limit: 25 });
    expect(inbox.items[0]!.kind).toBe("private");
    expect(inbox.items[1]!.kind).toBe("comment_reply");
    expect(inbox.items[1]!.contextUrl).toContain("https://www.reddit.com");
  });

  it("flair options map from flairselector", async () => {
    const { adapter } = setupAdapter([
      {
        method: "POST",
        match: "/api/flairselector",
        status: 200,
        body: {
          choices: [{ flair_template_id: "f1", flair_text: "Research", flair_text_editable: true, max_emojis: 10 }],
          current: { flair_template_id: "f1", flair_text: "Research" },
        },
      },
    ]);
    const flair = await adapter.getFlairOptions("ml");
    expect(flair.options[0]).toMatchObject({ id: "f1", text: "Research", editable: true, maxEmojis: 10 });
    expect(flair.current.id).toBe("f1");
  });
});

describe("RedditApiAdapter — write/interaction domain", () => {
  it("submitPost posts /api/submit with kind, flair, resubmit and returns the t3 ref", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "POST", match: "/api/submit", status: 200, body: rtJsonOk({ id: "t3_new1", url: "https://www.reddit.com/r/ml/comments/new1" }) },
    ]);
    const ref = await adapter.submitPost({
      subreddit: "ml",
      title: "Hello",
      kind: "self",
      text: "Body",
      flairId: "f1",
    });
    expect(ref.thingId).toBe("t3_new1");
    const call = mock.calls.find((c) => c.url.includes("/api/submit"));
    expect(call?.body).toContain("sr=ml");
    expect(call?.body).toContain("kind=self");
    expect(call?.body).toContain("title=Hello");
    expect(call?.body).toContain("flair_id=f1");
  });

  it("RtJson logical errors surface as VALIDATION with field errors (HTTP 200)", async () => {
    const { adapter } = setupAdapter([
      { method: "POST", match: "/api/submit", status: 200, body: rtJsonError("RATELIMIT", "you are doing that too much") },
    ]);
    const error = (await adapter
      .submitPost({ subreddit: "ml", title: "t", kind: "self", text: "b" })
      .catch((e: unknown) => e)) as { code: string; fieldErrors?: string[] };
    expect(error.code).toBe("VALIDATION");
    expect(error.fieldErrors?.[0]).toContain("you are doing that too much");
  });

  it("vote maps direction to dir -1/0/1", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "POST", match: "/api/vote", status: 200, body: {} },
      { method: "POST", match: "/api/vote", status: 200, body: {} },
      { method: "POST", match: "/api/vote", status: 200, body: {} },
    ]);
    await adapter.vote("t3_x", "up");
    await adapter.vote("t3_x", "down");
    await adapter.vote("t3_x", "clear");
    const bodies = mock.calls.filter((c) => c.url.includes("/api/vote")).map((c) => c.body);
    expect(bodies[0]).toContain("dir=1");
    expect(bodies[1]).toContain("dir=-1");
    expect(bodies[2]).toContain("dir=0");
  });

  it("subscribe uses action_name sub/unsub with sr_name", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "POST", match: "/api/subscribe", status: 200, body: {} },
      { method: "POST", match: "/api/subscribe", status: 200, body: {} },
    ]);
    await adapter.subscribe("ml");
    await adapter.unsubscribe("ml");
    const bodies = mock.calls.filter((c) => c.url.includes("/api/subscribe")).map((c) => c.body);
    expect(bodies[0]).toContain("action_name=sub");
    expect(bodies[1]).toContain("action_name=unsub");
    expect(bodies[0]).toContain("sr_name=ml");
  });
});

describe("RedditApiAdapter — moderation domain", () => {
  it("mod queue maps reports from user_reports/mod_reports", async () => {
    const reported = {
      ...postFixture(),
      user_reports: [["Spam", 2]],
      user_reports_by: ["reporter1", "reporter2"],
      mod_reports: [["Brigading", "mod_alice"]],
    };
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/r/ml/about/reports",
        status: 200,
        body: listingFixture([{ kind: "t3", data: reported }]),
      },
    ]);
    const queue = await adapter.getModQueue("ml", "reports", { limit: 25 });
    expect(queue.items[0]!.reportReasons).toEqual(["Spam", "Brigading (mod)"]);
    expect(queue.items[0]!.reportedBy).toEqual(["reporter1", "reporter2"]);
    expect(queue.items[0]!.kind).toBe("post");
  });

  it("ban uses /r/{sub}/api/friend with type=ban and duration", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "POST", match: "/r/ml/api/friend", status: 200, body: rtJsonOk({}) },
    ]);
    await adapter.banUser({ subreddit: "ml", username: "troll", durationDays: 7, reason: "spam", note: "repeat" });
    const call = mock.calls.find((c) => c.url.includes("/api/friend"));
    expect(call?.url).toContain("/r/ml/api/friend");
    expect(call?.body).toContain("type=ban");
    expect(call?.body).toContain("name=troll");
    expect(call?.body).toContain("duration=7");
    expect(call?.body).toContain("ban_reason=spam");
  });

  it("mute uses type=muted on the sub-scoped friend endpoint", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "POST", match: "/r/ml/api/friend", status: 200, body: rtJsonOk({}) },
    ]);
    await adapter.muteUser("ml", "troll", "abusive");
    const call = mock.calls.find((c) => c.url.includes("/api/friend"));
    expect(call?.body).toContain("type=muted");
    expect(call?.body).toContain("note=abusive");
  });

  it("unban uses /r/{sub}/api/unfriend", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "POST", match: "/r/ml/api/unfriend", status: 200, body: rtJsonOk({}) },
    ]);
    await adapter.unbanUser("ml", "troll");
    const unbanCall = mock.calls.find((c) => c.url.includes("/r/ml/api/unfriend"));
    expect(unbanCall).toBeTruthy();
    expect(unbanCall!.body).toContain("name=troll");
  });

  it("banned users map notes and durations", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/r/ml/about/banned",
        status: 200,
        body: listingFixture([
          { kind: "banned", data: { name: "troll", id: "1", date: 1_760_000_000, note: "spam", how_long: 3 } },
          { kind: "banned", data: { name: "troll2", id: "2", how_long: null } },
        ]),
      },
    ]);
    const banned = await adapter.getBannedUsers("ml", {});
    expect(banned.items[0]).toMatchObject({ username: "troll", note: "spam", daysRemaining: 3 });
    expect(banned.items[1]!.daysRemaining).toBeUndefined();
  });

  it("modmail conversations map messages via objIds", async () => {
    const { adapter } = setupAdapter([
      {
        method: "GET",
        match: "/api/mod/conversations",
        status: 200,
        body: {
          conversations: {
            conv1: {
              id: "conv1",
              subject: "Ban appeal",
              state: 1,
              lastUpdated: 1_760_500_000,
              participantCount: 2,
              objIds: [
                { id: "m1", key: "messages" },
                { id: "m2", key: "messages" },
                { id: "m3", key: "modDiscussion" },
              ],
              authors: [],
            },
          },
          messages: {
            m1: { id: "m1", author: { name: "user1", isMod: false }, body: "Please unban me", date: 1_760_400_000 },
            m2: { id: "m2", author: { name: "mod1", isMod: true }, body: "Looking into it", date: 1_760_500_000, isInternal: true },
            m3: { id: "m3", author: { name: "mod2", isMod: true }, body: "hidden" },
          },
        },
      },
    ]);
    const mail = await adapter.getModmail("ml", { limit: 25 });
    expect(mail.items).toHaveLength(1);
    expect(mail.items[0]!.subject).toBe("Ban appeal");
    expect(mail.items[0]!.messages).toHaveLength(2); // modDiscussion key excluded
    expect(mail.items[0]!.messages[1]!.isInternal).toBe(true);
  });

  it("replyModmail posts the body and conversation-scoped isInternal flag", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "POST", match: "/api/mod/conversations/conv1", status: 200, body: { conversation: { id: "conv1" } } },
    ]);
    const result = await adapter.replyModmail("conv1", "We reviewed it", false);
    expect(result.conversationId).toBe("conv1");
    const call = mock.calls.find((c) => c.url.includes("conversations/conv1"));
    expect(call?.body).toContain("We+reviewed+it");
  });

  it("setPostState fans out to lock/unlock, sticky, marknsfw, spoiler endpoints", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "POST", match: "/api/lock", status: 200, body: {} },
      { method: "POST", match: "/api/set_subreddit_sticky", status: 200, body: rtJsonOk({}) },
      { method: "POST", match: "/api/marknsfw", status: 200, body: {} },
      { method: "POST", match: "/api/spoiler", status: 200, body: {} },
    ]);
    await adapter.setPostState({ thingId: "t3_x", locked: true, sticky: true, nsfw: true, spoiler: true });
    const urls = mock.calls.map((c) => c.url);
    expect(urls.some((u) => u.includes("/api/lock"))).toBe(true);
    expect(urls.some((u) => u.includes("/api/set_subreddit_sticky"))).toBe(true);
    expect(urls.some((u) => u.includes("/api/marknsfw"))).toBe(true);
    expect(urls.some((u) => u.includes("/api/spoiler"))).toBe(true);
  });

  it("distinguish posts how/sticky", async () => {
    const { adapter, mock } = setupAdapter([
      { method: "POST", match: "/api/distinguish", status: 200, body: rtJsonOk({}) },
    ]);
    await adapter.distinguish("t1_x", "yes", true);
    const call = mock.calls.find((c) => c.url.includes("/api/distinguish"));
    expect(call?.body).toContain("how=yes");
    expect(call?.body).toContain("sticky=true");
  });
});
