import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import { CursorSchema, ListingLimitSchema } from "../../util/validation.js";
import { decodeCursor, encodeCursor } from "../../util/pagination.js";
import { subredditView } from "../views.js";
import { formatCount } from "../../util/text.js";

/** FR-02: subreddits the user subscribes to (Appendix A.1). */
export const getMySubscriptionsTool = defineTool({
  name: "reddit_get_my_subscriptions",
  title: "Get my subreddit subscriptions",
  description:
    "Lists the subreddits the authorised user subscribes to. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: true,
  requiredScopes: ["mysubreddits"],
  profile: "standard",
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
    const result = await ctx.reddit.getMySubscriptions({
      limit,
      after: decodeCursor(input.cursor),
    });
    const views = result.items.map(subredditView);
    const lines = views.map(
      (v) => `r/${v.name}${v.subscribers !== undefined ? ` (${formatCount(v.subscribers)} subs)` : ""}${v.nsfw ? " [NSFW]" : ""}`,
    );
    return {
      data: { subreddits: views, nextCursor: encodeCursor(result.after) },
      text: lines.length === 0 ? "No subscriptions visible." : lines.join("\n"),
    };
  },
});
