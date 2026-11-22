/**
 * Live moderation tools (read-only).
 *
 * Gated by REDDIT_LIVE_MOD in addition to the credentials + test subreddit,
 * because the account must actually moderate REDDIT_TEST_SUBREDDIT. Only
 * observational tools are exercised here: NO destructive mod action (remove,
 * ban, mute, lock, ...) is ever issued, even when the mod gate is enabled.
 */

import { expect, it } from "vitest";
import {
  callTool,
  describeLiveModeration,
  testSubreddit,
  withApiPacing,
  withClient,
} from "./harness.js";

describeLiveModeration("live moderation reads (requires REDDIT_LIVE_MOD + mod gate)", () => {
  it(
    "reddit_mod_list_subreddits lists the configured moderated subreddit",
    async () => {
      await withClient(async (client) => {
        const wanted = testSubreddit.toLowerCase();
        let found = false;
        let cursor: string | undefined;
        for (let page = 0; page < 3 && !found; page += 1) {
          const result = await withApiPacing(() =>
            callTool<{ subreddits: Array<{ name: string }>; nextCursor?: string }>(
              client,
              "reddit_mod_list_subreddits",
              { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
            ),
          );
          expect(Array.isArray(result.subreddits)).toBe(true);
          found = result.subreddits.some((sub) => sub.name.toLowerCase() === wanted);
          cursor = result.nextCursor;
          if (cursor === undefined) break;
        }
        expect(
          found,
          `the account must moderate r/${testSubreddit} when REDDIT_LIVE_MOD=1`,
        ).toBe(true);
      });
    },
    45_000,
  );

  it(
    "reddit_mod_get_queue reads the modqueue without acting on it",
    async () => {
      await withClient(async (client) => {
        const result = await withApiPacing(() =>
          callTool<{ subreddit: string; view: string; items: unknown[] }>(
            client,
            "reddit_mod_get_queue",
            { subreddit: testSubreddit, view: "modqueue", limit: 5 },
          ),
        );
        expect(result.subreddit).toBe(testSubreddit);
        expect(result.view).toBe("modqueue");
        expect(Array.isArray(result.items)).toBe(true);
      });
    },
    30_000,
  );

  it(
    "reddit_mod_get_log reads the mod log without acting on it",
    async () => {
      await withClient(async (client) => {
        const result = await withApiPacing(() =>
          callTool<{ subreddit: string; entries: unknown[] }>(client, "reddit_mod_get_log", {
            subreddit: testSubreddit,
            limit: 5,
          }),
        );
        expect(result.subreddit).toBe(testSubreddit);
        expect(Array.isArray(result.entries)).toBe(true);
      });
    },
    30_000,
  );
});
