/**
 * Live interaction tools: vote / save / subscribe and their reversals.
 * The target of every interaction is a post created inside the private test
 * subreddit; the post is deleted in a finally block. Subscription state is
 * restored to exactly how it was before the test (zero residue).
 */

import type { Client } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import {
  callTool,
  createSelfPost,
  describeLiveMutations,
  flushCleanups,
  installCleanupRegistry,
  testSubreddit,
  uniqueTitle,
  withApiPacing,
  withClient,
} from "./harness.js";

installCleanupRegistry();

/** Page through subscriptions so a large account doesn't cause a false negative. */
async function hasSubscription(client: Client, name: string): Promise<boolean> {
  const wanted = name.toLowerCase();
  let cursor: string | undefined;
  for (let page = 0; page < 3; page += 1) {
    const result = await withApiPacing(() =>
      callTool<{ subreddits: Array<{ name: string }>; nextCursor?: string }>(
        client,
        "reddit_get_my_subscriptions",
        { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
      ),
    );
    if (result.subreddits.some((sub) => sub.name.toLowerCase() === wanted)) return true;
    cursor = result.nextCursor;
    if (cursor === undefined) return false;
  }
  return false;
}

describeLiveMutations("live interactions (requires REDDIT_TEST_SUBREDDIT + interactions gate)", () => {
  it(
    "votes, saves and subscribes, verifies state, then reverses each action",
    async () => {
      let cleanupFailures: string[] = [];
      await withClient(async (client) => {
        try {
          // --- setup: a throwaway post inside the private test sub ------------
          const postId = await createSelfPost(
            client,
            testSubreddit,
            uniqueTitle("MCP live interactions"),
            "Automated interaction test; will be deleted.",
          );
          expect(postId).toMatch(/^t3_[a-z0-9]+$/);

          // --- vote up, then clear --------------------------------------------
          const up = await withApiPacing(() =>
            callTool<{ thingId: string; direction: string }>(client, "reddit_vote", {
              thing_id: postId,
              direction: "up",
              confirm: true,
            }),
          );
          expect(up.thingId).toBe(postId);
          expect(up.direction).toBe("up");

          const cleared = await withApiPacing(() =>
            callTool<{ direction: string }>(client, "reddit_vote", {
              thing_id: postId,
              direction: "clear",
              confirm: true,
            }),
          );
          expect(cleared.direction).toBe("clear");

          // --- save, then unsave ----------------------------------------------
          const saved = await withApiPacing(() =>
            callTool<{ thingId: string; saved: boolean }>(client, "reddit_save", { thing_id: postId }),
          );
          expect(saved.thingId).toBe(postId);
          expect(saved.saved).toBe(true);

          const unsaved = await withApiPacing(() =>
            callTool<{ saved: boolean }>(client, "reddit_unsave", { thing_id: postId }),
          );
          expect(unsaved.saved).toBe(false);

          // --- subscribe, verify via get_my_subscriptions, then unsubscribe ---
          const wasSubscribed = await hasSubscription(client, testSubreddit);
          const subscribed = await withApiPacing(() =>
            callTool<{ subreddit: string; subscribed: boolean }>(client, "reddit_subscribe", {
              subreddit: testSubreddit,
            }),
          );
          expect(subscribed.subreddit).toBe(testSubreddit);
          expect(subscribed.subscribed).toBe(true);
          expect(await hasSubscription(client, testSubreddit), "subscription must be visible").toBe(true);

          const unsubscribed = await withApiPacing(() =>
            callTool<{ subscribed: boolean }>(client, "reddit_unsubscribe", {
              subreddit: testSubreddit,
            }),
          );
          expect(unsubscribed.subscribed).toBe(false);

          // Restore the account's original subscription state if we changed it.
          if (wasSubscribed) {
            await withApiPacing(() =>
              callTool(client, "reddit_subscribe", { subreddit: testSubreddit }),
            );
          }
        } finally {
          // --- teardown: delete the interaction target ------------------------
          cleanupFailures = await flushCleanups();
        }
      });
      expect(cleanupFailures, "the interaction post must be deleted").toEqual([]);
    },
    180_000,
  );
});
