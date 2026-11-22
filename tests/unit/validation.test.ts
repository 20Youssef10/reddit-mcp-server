import { describe, expect, it } from "vitest";
import {
  parseRedditPostUrl,
  SubredditNameSchema,
  SubredditTargetSchema,
  ThingIdSchema,
  UsernameSchema,
} from "../../src/util/validation.js";
import {
  decodeCursor,
  decodeMoreChildrenToken,
  encodeCursor,
  encodeMoreChildrenToken,
} from "../../src/util/pagination.js";
import { clipText, excerpt, formatCount } from "../../src/util/text.js";

describe("input validation (plan §11.4)", () => {
  it("accepts valid subreddit names and aliases, strips r/ prefix", () => {
    expect(SubredditNameSchema.parse("MachineLearning")).toBe("MachineLearning");
    expect(SubredditNameSchema.parse("r/MachineLearning")).toBe("MachineLearning");
    expect(SubredditNameSchema.parse("all")).toBe("all");
    expect(SubredditNameSchema.parse("popular")).toBe("popular");
    expect(SubredditNameSchema.safeParse("x").success).toBe(false);
    expect(SubredditNameSchema.safeParse("bad-name-with-dash").success).toBe(false);
    expect(SubredditNameSchema.safeParse("a".repeat(25)).success).toBe(false);
  });

  it("accepts multi-subreddit and user multireddit targets", () => {
    expect(SubredditTargetSchema.parse("news+worldnews")).toBe("news+worldnews");
    expect(SubredditTargetSchema.parse("u/alice/m/tech")).toBe("u/alice/m/tech");
    expect(SubredditTargetSchema.parse("r/all")).toBe("all");
    expect(SubredditTargetSchema.safeParse("a+b").success).toBe(false);
    expect(SubredditTargetSchema.safeParse("u/alice/m/te!ch").success).toBe(false);
  });

  it("validates thing ids as t[1-9]_[a-z0-9]+", () => {
    expect(ThingIdSchema.parse("t3_abc123")).toBe("t3_abc123");
    expect(ThingIdSchema.parse("t1_zz9")).toBe("t1_zz9");
    expect(ThingIdSchema.safeParse("t0_abc").success).toBe(false);
    expect(ThingIdSchema.safeParse("t3_ABC").success).toBe(false);
    expect(ThingIdSchema.safeParse("abc123").success).toBe(false);
  });

  it("validates usernames", () => {
    expect(UsernameSchema.parse("researcher_42")).toBe("researcher_42");
    expect(UsernameSchema.safeParse("ab").success).toBe(false);
    expect(UsernameSchema.safeParse("a".repeat(25)).success).toBe(false);
  });

  it("parses reddit.com permalinks and rejects other hosts (SSRF control)", () => {
    expect(parseRedditPostUrl("https://www.reddit.com/r/MachineLearning/comments/1abcde/some_title/")).toEqual({
      postId: "1abcde",
      subreddit: "MachineLearning",
    });
    expect(parseRedditPostUrl("https://old.reddit.com/comments/1abcde/")).toEqual({ postId: "1abcde" });
    expect(parseRedditPostUrl("https://redd.it/1abcde")).toEqual({ postId: "1abcde" });
    expect(parseRedditPostUrl("https://evil.example.com/r/x/comments/1abcde/")).toBeNull();
    expect(parseRedditPostUrl("https://www.reddit.com/r/MachineLearning/")).toBeNull();
    expect(parseRedditPostUrl("not a url")).toBeNull();
  });
});

describe("pagination cursors (FR-08)", () => {
  it("round-trips an after anchor as an opaque token", () => {
    const cursor = encodeCursor("t3_abc123");
    expect(cursor).toBeDefined();
    expect(cursor).not.toContain("t3_abc123"); // opaque
    expect(decodeCursor(cursor)).toBe("t3_abc123");
  });

  it("returns undefined for empty anchors", () => {
    expect(encodeCursor(null)).toBeUndefined();
    expect(encodeCursor("")).toBeUndefined();
    expect(decodeCursor(undefined)).toBeUndefined();
  });

  it("rejects garbage cursors with a clear error", () => {
    expect(() => decodeCursor("garbage!!!")).toThrow(/Invalid pagination cursor/);
    expect(() => decodeCursor(Buffer.from("nope").toString("base64url"))).toThrow(/Invalid pagination cursor/);
  });

  it("keeps legacy {v:1,a} cursors decodable", () => {
    const legacy = Buffer.from(JSON.stringify({ v: 1, a: "t3_old" }), "utf8").toString("base64url");
    expect(decodeCursor(legacy)).toBe("t3_old");
  });

  it("more-children tokens are a distinct kind and cannot be used as after cursors (C2)", () => {
    const token = encodeMoreChildrenToken(["abc1", "abc2"]);
    expect(token).toBeDefined();
    expect(token).not.toContain("abc1"); // opaque
    expect(decodeMoreChildrenToken(token)).toEqual(["abc1", "abc2"]);
    expect(() => decodeCursor(token)).toThrow(/more-children continuation token/);
    const after = encodeCursor("t3_abc123");
    expect(() => decodeMoreChildrenToken(after)).toThrow(/Invalid more-children continuation token/);
  });

  it("hard-bounds the number of IDs a continuation token can carry", () => {
    const many = Array.from({ length: 500 }, (_unused, i) => `id${i}`);
    expect(decodeMoreChildrenToken(encodeMoreChildrenToken(many))).toHaveLength(200);
    expect(encodeMoreChildrenToken([])).toBeUndefined();
    expect(decodeMoreChildrenToken(undefined)).toBeUndefined();
  });
});

describe("text helpers", () => {
  it("clips text with a truncation marker", () => {
    const long = "word ".repeat(200);
    const clipped = clipText(long, 100);
    expect(clipped.length).toBeLessThanOrEqual(100);
    expect(clipped.endsWith("[truncated]")).toBe(true);
    expect(clipText("short", 100)).toBe("short");
  });

  it("collapses whitespace in excerpts", () => {
    expect(excerpt("line1\nline2\ttabbed   end", 100)).toBe("line1 line2 tabbed end");
    expect(excerpt("", 10)).toBeUndefined();
    expect(excerpt(undefined, 10)).toBeUndefined();
  });

  it("formats counts compactly", () => {
    expect(formatCount(950)).toBe("950");
    expect(formatCount(1_500)).toBe("1.5k");
    expect(formatCount(25_000)).toBe("25k");
    expect(formatCount(2_500_000)).toBe("2.5M");
    expect(formatCount(undefined)).toBe("0");
  });
});
