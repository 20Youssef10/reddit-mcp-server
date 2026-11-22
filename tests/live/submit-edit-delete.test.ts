/**
 * Live write chain: submit a post, edit it, add a comment reply, then delete
 * every created thing. Everything is created inside REDDIT_TEST_SUBREDDIT and
 * removed again in a finally block (plus the afterAll safety net).
 */

import { expect, it } from "vitest";
import {
  callTool,
  createComment,
  createSelfPost,
  describeLiveMutations,
  flushCleanups,
  installCleanupRegistry,
  testSubreddit,
  uniqueTitle,
  withClient,
  withSpacing,
} from "./harness.js";

installCleanupRegistry();

describeLiveMutations("live write chain (requires REDDIT_TEST_SUBREDDIT)", () => {
  it(
    "submits a self-post, edits it, replies, and deletes all created things",
    async () => {
      let cleanupFailures: string[] = [];
      await withClient(async (client) => {
        try {
          // --- setup / action -------------------------------------------------
          const postId = await createSelfPost(
            client,
            testSubreddit,
            uniqueTitle("MCP live submit-edit-delete"),
            "Initial body — automated live test; will be deleted.",
          );
          expect(postId, "submit_post must return a post fullname").toMatch(/^t3_[a-z0-9]+$/);

          const edited = await withSpacing(() =>
            callTool<{ thingId: string }>(client, "reddit_edit_content", {
              thing_id: postId,
              text: "Edited body — automated live test; will be deleted.",
            }),
          );
          expect(edited.thingId).toBe(postId);

          // Extend the chain to a comment reply on the freshly created post.
          const commentId = await createComment(
            client,
            postId,
            "Automated reply — will be deleted with its parent.",
          );
          expect(commentId, "submit_comment must return a comment fullname").toMatch(/^t1_[a-z0-9]+$/);
        } finally {
          // --- teardown: delete the comment before its parent (LIFO) ----------
          cleanupFailures = await flushCleanups();
        }
      });
      // Verifies the delete tool actually reported success for every thing.
      expect(cleanupFailures, "all created things must be deleted").toEqual([]);
    },
    120_000,
  );
});
