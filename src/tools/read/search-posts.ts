import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import {
  CursorSchema,
  ListingLimitSchema,
  SearchSortSchema,
  SubredditNameSchema,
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

/** FR-02: post search, optionally subreddit-scoped (Appendix A.1). */
export const searchPostsTool = defineTool({
  name: "reddit_search_posts",
  title: "Search Reddit posts",
  description:
    "Full-text search over Reddit posts, optionally restricted to one subreddit. " +
    "Use it to find threads about a topic; sort by relevance/top/new. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: false,
  requiredScopes: ["read"],
  profile: "minimal",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    query: z.string().min(1).max(512).describe("Search query"),
    subreddit: SubredditNameSchema.optional().describe("Restrict search to this subreddit"),
    sort: SearchSortSchema.optional().describe("Sort (default relevance)"),
    time: TimeRangeSchema.optional().describe("Time window"),
    limit: ListingLimitSchema.optional().describe("Page size (default 25)"),
    cursor: CursorSchema.optional().describe("Pagination cursor from a previous call"),
  }),
  outputSchema: z.object({
    query: z.string(),
    subreddit: z.string().optional(),
    posts: z.array(PostSummarySchema),
    nextCursor: z.string().optional(),
    omittedNsfw: z.number().optional(),
    ...outputBudgetFields,
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.listingDefaultLimit;
    const result = await ctx.reddit.searchPosts({
      query: input.query,
      subreddit: input.subreddit,
      sort: input.sort ?? "relevance",
      time: input.time,
      options: { limit, after: decodeCursor(input.cursor) },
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
    lines.push(...(budgeted.items.length === 0 ? ["No results."] : budgeted.items.map(renderPostLine)));
    return {
      data: {
        query: input.query,
        subreddit: input.subreddit,
        posts: budgeted.items,
        nextCursor: encodeCursor(result.after),
        omittedNsfw: filtered.omittedNsfw > 0 ? filtered.omittedNsfw : undefined,
        ...budget,
      },
      text: lines.join("\n"),
    };
  },
});
