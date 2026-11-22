import { z } from "zod";
import { defineTool } from "../define.js";
import {
  CursorSchema,
  ListingLimitSchema,
  ModLogActionSchema,
  SubredditNameSchema,
  UsernameSchema,
} from "../../util/validation.js";
import { decodeCursor, encodeCursor } from "../../util/pagination.js";
import { modLogView, ModLogViewSchema } from "../views.js";
import { applyByteBudget, jsonSize } from "../../services/budget.js";

/** FR-05: moderator action log (Appendix A.4). */
export const modGetLogTool = defineTool({
  name: "reddit_mod_get_log",
  title: "Get mod log",
  description:
    "Returns the moderator action log of a subreddit the authorised user moderates, optionally filtered " +
    "by action type (e.g. removelink, banuser) or moderator. " +
    "Mod log data is provided solely for performing moderation duties (Reddit policy).",
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modlog"],
  profile: "full",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe("Subreddit you moderate"),
    action: ModLogActionSchema.optional().describe("Filter by action type"),
    mod: UsernameSchema.optional().describe("Filter by moderator username"),
    limit: ListingLimitSchema.optional().describe("Page size (default 25)"),
    cursor: CursorSchema.optional().describe("Pagination cursor from a previous call"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    entries: z.array(ModLogViewSchema),
    nextCursor: z.string().optional(),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.listingDefaultLimit;
    const result = await ctx.reddit.getModLog(input.subreddit, {
      limit,
      after: decodeCursor(input.cursor),
      action: input.action,
      mod: input.mod,
    });
    const views = result.items.map(modLogView);
    const budgeted = applyByteBudget(views, ctx.config.budgets.structuredMaxBytes, jsonSize);
    const lines = budgeted.items.map(
      (e) => `${e.createdAt} u/${e.mod} — ${e.action}${e.targetTitle ? ` on “${e.targetTitle}”` : ""}${e.details ? ` (${e.details})` : ""}`,
    );
    return {
      data: { subreddit: input.subreddit, entries: budgeted.items, nextCursor: encodeCursor(result.after) },
      text: lines.length === 0 ? "No mod log entries." : lines.join("\n"),
    };
  },
});
