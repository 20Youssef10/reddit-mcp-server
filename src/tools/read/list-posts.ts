import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import {
  CursorSchema,
  ListingLimitSchema,
  SortFeedSchema,
  SubredditTargetSchema,
  TimeRangeSchema,
} from "../../util/validation.js";
import { decodeCursor, encodeCursor } from "../../util/pagination.js";
import {
  postSummaryView,
  renderPostLine,
  PostSummarySchema,
  outputBudget,
  outputBudgetFields,
  renderBudgetLine,
} from "../views.js";
import { applyByteBudget, jsonSize } from "../../services/budget.js";
import { UNTRUSTED_CONTENT_BANNER } from "../../util/text.js";

/** FR-02 / FR-08 / FR-09 / FR-10: feed listings with cursor pagination,
 * budgets, and NSFW filtering (Appendix A.1). */
export const listPostsTool = defineTool({
  name: "reddit_list_posts",
  title: "List subreddit posts",
  description:
    "Lists posts from a subreddit feed: hot, new, top, rising, controversial, or best. " +
    "For top/controversial you can set a time window (hour/day/week/month/year/all). " +
    "Use cursors (nextCursor) to fetch the next page. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: false,
  requiredScopes: ["read"],
  profile: "minimal",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    subreddit: SubredditTargetSchema.describe(
      "Subreddit name, multi (a+b), or user multireddit (u/name/m/multi); aliases all/popular allowed",
    ),
    sort: SortFeedSchema.default("hot").describe("Feed sort"),
    time: TimeRangeSchema.optional().describe("Time window (only applies to top and controversial)"),
    limit: ListingLimitSchema.optional().describe("Page size (default 25)"),
    cursor: CursorSchema.optional().describe("Pagination cursor from a previous call"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    sort: z.string(),
    posts: z.array(PostSummarySchema),
    nextCursor: z.string().optional(),
    omittedNsfw: z.number().optional(),
    ...outputBudgetFields,
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.listingDefaultLimit;
    const result = await ctx.reddit.listPosts(input.subreddit, input.sort, input.time, {
      limit,
      after: decodeCursor(input.cursor),
    });
    const filtered = ctx.nsfw.filterListing(result.items);
    const mapped = filtered.items.map((post) => postSummaryView(post, 200));
    const budgeted = applyByteBudget(mapped, ctx.config.budgets.structuredMaxBytes, jsonSize);
    const budget = outputBudget({
      truncated: budgeted.truncated,
      omittedCount: mapped.length - budgeted.items.length,
      reason: budgeted.truncated ? "byte" : undefined,
      applied: {
        listingMaxLimit: ctx.config.budgets.listingMaxLimit,
        bodyMaxChars: ctx.config.budgets.bodyMaxChars,
        structuredMaxBytes: ctx.config.budgets.structuredMaxBytes,
      },
    });
    const note = ctx.nsfw.listingNote(filtered.omittedNsfw);
    const lines = [UNTRUSTED_CONTENT_BANNER];
    if (note) lines.push(`${note}.`);
    const budgetLine = renderBudgetLine(budget);
    if (budgetLine !== undefined) lines.push(budgetLine);
    if (budgeted.items.length === 0) {
      lines.push("No posts returned.");
    } else {
      lines.push(...budgeted.items.map(renderPostLine));
    }
    return {
      data: {
        subreddit: input.subreddit,
        sort: input.sort,
        posts: budgeted.items,
        nextCursor: encodeCursor(result.after),
        omittedNsfw: filtered.omittedNsfw > 0 ? filtered.omittedNsfw : undefined,
        ...budget,
      },
      text: lines.join("\n"),
    };
  },
});
