/**
 * Branch-coverage complements: exercises the optional-field coercions,
 * renderer flag combinations, and defensive fallbacks that happy-path tests
 * skip (plan §12.1 gate: >=85% branches).
 */

import { describe, expect, it } from "vitest";
import {
  clipText,
  excerpt,
  formatCount,
  formatUnixTime,
  frameUntrusted,
} from "../../src/util/text.js";
import {
  bannedUserView,
  commentView,
  modLogView,
  modQueueItemView,
  postDetailView,
  postSummaryView,
  renderCommentTree,
  renderMessage,
  renderPostDetail,
  renderPostLine,
  subredditView,
  messageView,
} from "../../src/tools/views.js";
import type {
  BannedUser,
  Comment,
  MessageItem,
  ModLogEntry,
  ModQueueItem,
  Post,
} from "../../src/reddit/port.js";
import { decodeCursor } from "../../src/util/pagination.js";
import { applyByteBudget, jsonSize } from "../../src/services/budget.js";

function basePost(overrides: Partial<Post> = {}): Post {
  return {
    id: "t3_x",
    subreddit: "ml",
    author: "alice",
    title: "Title",
    kind: "self",
    selftext: "body",
    url: undefined,
    permalink: "https://www.reddit.com/r/ml/comments/x/",
    score: 10,
    upvoteRatio: 0.9,
    numComments: 2,
    createdAt: "2026-01-01T00:00:00.000Z",
    edited: false,
    nsfw: false,
    spoiler: false,
    locked: false,
    stickied: false,
    distinguished: undefined,
    flair: undefined,
    removed: false,
    ...overrides,
  };
}

function baseComment(overrides: Partial<Comment> = {}): Comment {
  return {
    id: "t1_c",
    postId: "t3_x",
    author: "bob",
    body: "body text",
    score: 5,
    createdAt: "2026-01-01T00:00:00.000Z",
    edited: true,
    isSubmitter: true,
    distinguished: "moderator",
    stickied: true,
    replies: [],
    omittedReplies: 0,
    ...overrides,
  };
}

describe("view mappers — optional fields", () => {
  it("postSummaryView includes link/flair fields when present", () => {
    const view = postSummaryView(basePost({ kind: "link", url: "https://example.com", flair: "News" }), 200);
    expect(view.url).toBe("https://example.com");
    expect(view.flair).toBe("News");
    expect(view.kind).toBe("link");
    const bare = postSummaryView(basePost(), 200);
    expect(bare.url).toBeUndefined();
    expect(bare.flair).toBeUndefined();
    expect(bare.excerpt).toBe("body");
  });

  it("postDetailView marks all flags and withheld content", () => {
    const view = postDetailView(
      basePost({
        nsfw: true,
        spoiler: true,
        locked: true,
        stickied: true,
        distinguished: "moderator",
        removed: true,
        edited: true,
        upvoteRatio: undefined,
      }),
      4_000,
      true,
    );
    expect(view).toMatchObject({ nsfw: true, spoiler: true, locked: true, stickied: true, removed: true, contentWithheld: true });
    expect(view.upvoteRatio).toBeUndefined();
    expect(view.selftext).toBeUndefined(); // withheld drops the body
  });

  it("postDetailView clips long selftext", () => {
    const view = postDetailView(basePost({ selftext: "x".repeat(10_000) }), 1_000, false);
    expect(view.selftext!.length).toBeLessThanOrEqual(1_000);
    expect(view.selftext).toContain("[truncated]");
  });

  it("subredditView always provides the canonical url", () => {
    const view = subredditView({
      name: "ml",
      title: undefined,
      subscribers: undefined,
      activeUsers: undefined,
      nsfw: true,
      quarantined: true,
      description: undefined,
      subscribed: null,
    });
    expect(view.url).toBe("https://www.reddit.com/r/ml/");
    expect(view.nsfw).toBe(true);
    expect(view.quarantined).toBe(true);
  });

  it("commentView recursively maps and clips nested replies", () => {
    const tree = baseComment({
      body: "y".repeat(600),
      replies: [baseComment({ id: "t1_r", body: "short", distinguished: undefined, stickied: false, isSubmitter: false })],
    });
    const view = commentView(tree, 500);
    expect(view.body).toContain("[truncated]");
    expect(view.replies).toHaveLength(1);
    expect(view.replies[0]!.distinguished).toBeUndefined();
  });

  it("messageView maps nested replies and optional context", () => {
    const message: MessageItem = {
      id: "t4_m",
      kind: "mention",
      author: "bob",
      subject: undefined,
      body: "you were mentioned",
      createdAt: "2026-01-01T00:00:00.000Z",
      subreddit: "ml",
      linkTitle: "Thread",
      contextUrl: "https://www.reddit.com/x",
      unread: false,
      replies: [
        { id: "t4_r", kind: "private", author: "alice", subject: "Re", body: "hi", createdAt: "2026-01-01T00:00:00.000Z", subreddit: undefined, linkTitle: undefined, contextUrl: undefined, unread: true, replies: [] },
      ],
    };
    const view = messageView(message, 500);
    expect(view.replies[0]!.unread).toBe(true);
    expect(view.subject).toBeUndefined();
  });

  it("mod views map optional target fields", () => {
    const log: ModLogEntry = {
      action: "banuser",
      mod: "mod",
      targetTitle: undefined,
      targetAuthor: "troll",
      targetPermalink: undefined,
      details: "3 days",
      description: undefined,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    expect(modLogView(log).targetAuthor).toBe("troll");
    const banned: BannedUser = { username: "troll", note: undefined, bannedAt: undefined, daysRemaining: undefined };
    expect(bannedUserView(banned)).toEqual({ username: "troll" });
    const queue: ModQueueItem = {
      kind: "comment",
      thingId: "t1_c",
      subreddit: "ml",
      author: "bob",
      title: undefined,
      body: "b".repeat(600),
      reportReasons: [],
      reportedBy: [],
      score: -5,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const queueView = modQueueItemView(queue, 500);
    expect(queueView.body!.length).toBeLessThanOrEqual(500);
    expect(queueView.title).toBeUndefined();
  });
});

describe("text renderers — flag combinations", () => {
  it("renderPostLine shows every flag badge", () => {
    const line = renderPostLine({
      ...postSummaryView(basePost({ nsfw: true, spoiler: true, locked: true, stickied: true, removed: true }), 100),
    });
    expect(line).toContain("[NSFW,spoiler,locked,sticky,removed]");
    expect(line).toContain('"Title"');
  });

  it("renderPostLine hides the badge block for clean posts", () => {
    const line = renderPostLine(postSummaryView(basePost(), 100));
    expect(line).not.toContain("[");
    expect(line).toContain("r/ml");
    expect(line).toContain("u/alice");
    expect(line).toContain("10 pts");
  });

  it("renderPostDetail appends body and withheld notes", () => {
    const withBody = renderPostDetail(postDetailView(basePost(), 4_000, false));
    expect(withBody).toContain("body: \"body\"");
    const withheld = renderPostDetail(postDetailView(basePost(), 4_000, true));
    expect(withheld).toContain("[NSFW content withheld by policy]");
  });

  it("renderCommentTree renders badges and nesting", () => {
    const text = renderCommentTree([
      commentView(baseComment(), 500),
    ]);
    expect(text).toContain("[OP,mod,sticky]");
    const nested = renderCommentTree([
      commentView(baseComment({ replies: [baseComment({ id: "t1_d", isSubmitter: false, distinguished: undefined, stickied: false })] }), 500),
    ]);
    expect(nested).toContain("\n  ");
  });

  it("renderMessage renders subjects, unread markers and nested replies", () => {
    const text = renderMessage(
      messageView(
        {
          id: "t4_m",
          kind: "private",
          author: "bob",
          subject: "Hi",
          body: "hello there",
          createdAt: "2026-01-01T00:00:00.000Z",
          subreddit: undefined,
          linkTitle: undefined,
          contextUrl: undefined,
          unread: true,
          replies: [],
        },
        500,
      ),
    );
    expect(text).toContain("re: \"Hi\"");
    expect(text).toContain("(unread)");
  });
});

describe("text util branches", () => {
  it("clipText cuts at whitespace when reasonable", () => {
    const clipped = clipText("alpha beta gamma delta epsilon zeta", 20);
    expect(clipped.endsWith("[truncated]")).toBe(true);
    expect(clipped.startsWith("alpha")).toBe(true);
    // A cut point dominated by whitespace trims back to the last space.
    const spaced = clipText("word ".repeat(20), 50);
    expect(spaced.endsWith("[truncated]")).toBe(true);
    expect(spaced.includes(" ")).toBe(true);
    expect(spaced.length).toBeLessThanOrEqual(50);
  });

  it("formatCount handles negatives and exact thousands", () => {
    expect(formatCount(-1_500)).toBe("-1.5k");
    expect(formatCount(10_000)).toBe("10k");
    expect(formatCount(999)).toBe("999");
  });

  it("formatUnixTime guards zero and undefined", () => {
    expect(formatUnixTime(0)).toBeUndefined();
    expect(formatUnixTime(undefined)).toBeUndefined();
    expect(formatUnixTime(1_760_000_000)).toContain("2025");
  });

  it("frameUntrusted handles empty and whitespace content", () => {
    expect(frameUntrusted("")).toBe("");
    expect(frameUntrusted(null)).toBe("");
    expect(frameUntrusted("  a  b  ")).toBe('"a b"');
  });

  it("excerpt returns undefined for whitespace-only input", () => {
    expect(excerpt("   ", 10)).toBeUndefined();
  });
});

describe("cursor and budget edge branches", () => {
  it("cursor rejects structurally wrong JSON", () => {
    const bad = Buffer.from(JSON.stringify({ v: 2, a: "x" })).toString("base64url");
    expect(() => decodeCursor(bad)).toThrow(/unrecognised format/);
    const bad2 = Buffer.from("[1,2,3]").toString("base64url");
    expect(() => decodeCursor(bad2)).toThrow(/Invalid pagination cursor/);
  });

  it("applyByteBudget with an exact fit reports no truncation", () => {
    const items = [{ a: 1 }, { b: 2 }];
    const result = applyByteBudget(items, jsonSize(items) + 16, jsonSize);
    expect(result.truncated).toBe(false);
    expect(result.items).toEqual(items);
  });
});
