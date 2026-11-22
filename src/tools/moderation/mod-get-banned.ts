import { z } from "zod";
import { defineTool } from "../define.js";
import { CursorSchema, ListingLimitSchema, SubredditNameSchema } from "../../util/validation.js";
import { decodeCursor, encodeCursor } from "../../util/pagination.js";
import { bannedUserView, BannedUserViewSchema } from "../views.js";
import { frameUntrusted } from "../../util/text.js";

/** FR-05: banned users list (Appendix A.4; scope verify-marked). */
export const modGetBannedTool = defineTool({
  name: "reddit_mod_get_banned",
  title: "Get banned users",
  description:
    "Lists users banned from a subreddit the authorised user moderates, with notes and remaining duration. " +
    "Ban data is provided solely for performing moderation duties (Reddit policy).",
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modcontributors"],
  profile: "full",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe("Subreddit you moderate"),
    limit: ListingLimitSchema.optional().describe("Page size (default 25)"),
    cursor: CursorSchema.optional().describe("Pagination cursor from a previous call"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    users: z.array(BannedUserViewSchema),
    nextCursor: z.string().optional(),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.listingDefaultLimit;
    const result = await ctx.reddit.getBannedUsers(input.subreddit, {
      limit,
      after: decodeCursor(input.cursor),
    });
    const views = result.items.map(bannedUserView);
    const lines = views.map(
      (u) =>
        // F-03: ban notes are moderator-authored free text — frame as data.
        `- u/${u.username}${u.daysRemaining !== undefined ? ` (${u.daysRemaining}d left)` : " (permanent)"}${u.note ? ` — ${frameUntrusted(u.note)}` : ""}`,
    );
    return {
      data: { subreddit: input.subreddit, users: views, nextCursor: encodeCursor(result.after) },
      text: lines.length === 0 ? "No banned users." : lines.join("\n"),
    };
  },
});
