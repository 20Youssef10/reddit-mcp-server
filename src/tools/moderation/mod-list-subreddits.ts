import { z } from "zod";
import { defineTool } from "../define.js";
import { CursorSchema, ListingLimitSchema } from "../../util/validation.js";
import { decodeCursor, encodeCursor } from "../../util/pagination.js";
import { subredditView } from "../views.js";

/** FR-05: subreddits the user moderates (Appendix A.4; scope verify-marked). */
export const modListSubredditsTool = defineTool({
  name: "reddit_mod_list_subreddits",
  title: "List moderated subreddits",
  description:
    "Lists the subreddits in which the authorised user is a moderator. " +
    "All moderation tools operate only on these subreddits.",
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["mysubreddits", "modself"],
  profile: "full",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: z.object({
    limit: ListingLimitSchema.optional().describe("Page size (default 25)"),
    cursor: CursorSchema.optional().describe("Pagination cursor from a previous call"),
  }),
  outputSchema: z.object({
    subreddits: z.array(
      z.object({
        name: z.string(),
        title: z.string().optional(),
        subscribers: z.number().optional(),
        activeUsers: z.number().optional(),
        nsfw: z.boolean(),
        quarantined: z.boolean(),
        description: z.string().optional(),
        url: z.string().optional(),
      }),
    ),
    nextCursor: z.string().optional(),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.listingDefaultLimit;
    const result = await ctx.reddit.getModeratedSubreddits({
      limit,
      after: decodeCursor(input.cursor),
    });
    const views = result.items.map(subredditView);
    return {
      data: { subreddits: views, nextCursor: encodeCursor(result.after) },
      text:
        views.length === 0
          ? "You do not moderate any subreddits."
          : `Moderating: ${views.map((v) => `r/${v.name}`).join(", ")}`,
    };
  },
});
