/**
 * Live read tools: real API round-trips for the observational tool domain.
 * Read-only — no private test subreddit is required (only credentials).
 */

import { expect, it } from "vitest";
import { callTool, describeLive, readSubreddit, withClient } from "./harness.js";

describeLive("live read tools (real credentials required)", () => {
  it(
    "reddit_get_me returns the authorised identity",
    async () => {
      await withClient(async (client) => {
        const me = await callTool<{ username: string; isMod: boolean; linkKarma: number }>(
          client,
          "reddit_get_me",
        );
        expect(me.username.length).toBeGreaterThan(0);
        expect(typeof me.isMod).toBe("boolean");
        expect(typeof me.linkKarma).toBe("number");
      });
    },
    30_000,
  );

  it(
    "reddit_list_posts returns a structured post listing",
    async () => {
      await withClient(async (client) => {
        const result = await callTool<{ subreddit: string; posts: Array<{ id: string; title: string }> }>(
          client,
          "reddit_list_posts",
          { subreddit: readSubreddit, sort: "hot", limit: 5 },
        );
        expect(result.subreddit).toBe(readSubreddit);
        expect(Array.isArray(result.posts)).toBe(true);
        for (const post of result.posts) {
          expect(post.id).toMatch(/^t3_[a-z0-9]+$/);
          expect(typeof post.title).toBe("string");
        }
      });
    },
    30_000,
  );

  it(
    "reddit_search_posts returns results for a query",
    async () => {
      await withClient(async (client) => {
        const result = await callTool<{ query: string; posts: unknown[] }>(client, "reddit_search_posts", {
          query: "hello",
          sort: "relevance",
          limit: 5,
        });
        expect(result.query).toBe("hello");
        expect(Array.isArray(result.posts)).toBe(true);
      });
    },
    30_000,
  );

  it(
    "reddit_get_comments reads a real post's comment tree",
    async () => {
      await withClient(async (client) => {
        // get_comments takes a bare base36 post id, so discover one first.
        const listing = await callTool<{ posts: Array<{ id: string }> }>(client, "reddit_list_posts", {
          subreddit: readSubreddit,
          sort: "hot",
          limit: 5,
        });
        const fullId = listing.posts[0]?.id;
        expect(fullId, `${readSubreddit} returned no posts to read comments from`).toBeDefined();
        const postId = fullId!.replace(/^t3_/, "");
        const thread = await callTool<{ postId: string; comments: unknown[]; includedCount: number }>(
          client,
          "reddit_get_comments",
          { post_id: postId, limit: 5, depth: 2 },
        );
        expect(thread.postId).toBe(postId);
        expect(Array.isArray(thread.comments)).toBe(true);
        expect(typeof thread.includedCount).toBe("number");
      });
    },
    45_000,
  );

  it(
    "reddit_get_inbox returns a structured inbox",
    async () => {
      await withClient(async (client) => {
        const result = await callTool<{ box: string; messages: unknown[] }>(client, "reddit_get_inbox", {
          box: "inbox",
          limit: 5,
        });
        expect(result.box).toBe("inbox");
        expect(Array.isArray(result.messages)).toBe(true);
      });
    },
    30_000,
  );
});
