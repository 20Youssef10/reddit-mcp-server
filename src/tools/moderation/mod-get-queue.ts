import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import { CursorSchema, ListingLimitSchema, ModQueueViewSchema, SubredditNameSchema } from "../../util/validation.js";
import { decodeCursor, encodeCursor } from "../../util/pagination.js";
import {
  modQueueItemView,
  ModQueueItemSchema,
  outputBudget,
  outputBudgetFields,
  renderBudgetLine,
} from "../views.js";
import { applyByteBudget, jsonSize } from "../../services/budget.js";
import { frameUntrusted, UNTRUSTED_CONTENT_BANNER } from "../../util/text.js";

/** FR-05: queue views (Appendix A.4). */
export const modGetQueueTool = defineTool({
  name: "reddit_mod_get_queue",
  title: "Get moderation queue",
  description:
    "Returns a moderation queue view for a subreddit you moderate: modqueue (needs review), reports, " +
    "unmoderated, edited, or spam. Use it to triage content; act with reddit_mod_approve / reddit_mod_remove. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modposts", "read"],
  profile: "full",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe("Subreddit you moderate"),
    view: ModQueueViewSchema.optional().describe("Queue view (default modqueue)"),
    limit: ListingLimitSchema.optional().describe("Page size (default 25)"),
    cursor: CursorSchema.optional().describe("Pagination cursor from a previous call"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    view: z.string(),
    items: z.array(ModQueueItemSchema),
    nextCursor: z.string().optional(),
    ...outputBudgetFields,
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.listingDefaultLimit;
    const view = input.view ?? "modqueue";
    const result = await ctx.reddit.getModQueue(input.subreddit, view, {
      limit,
      after: decodeCursor(input.cursor),
    });
    const views = result.items.map((item) => modQueueItemView(item, ctx.config.budgets.bodyMaxChars));
    const budgeted = applyByteBudget(views, ctx.config.budgets.structuredMaxBytes, jsonSize);
    const budget = outputBudget({
      truncated: budgeted.truncated,
      omittedCount: views.length - budgeted.items.length,
      reason: budgeted.truncated ? "byte" : undefined,
      applied: {
        listingMaxLimit: ctx.config.budgets.listingMaxLimit,
        bodyMaxChars: ctx.config.budgets.bodyMaxChars,
        structuredMaxBytes: ctx.config.budgets.structuredMaxBytes,
      },
    });
    const lines = [UNTRUSTED_CONTENT_BANNER];
    const budgetLine = renderBudgetLine(budget);
    if (budgetLine !== undefined) lines.push(budgetLine);
    if (budgeted.items.length === 0) {
      lines.push(`Queue '${view}' for r/${input.subreddit} is empty.`);
    } else {
      for (const item of budgeted.items) {
        // F-03: titles, bodies and report reasons are user-authored — frame them.
        const head = frameUntrusted(item.kind === "post" ? item.title ?? "(no title)" : clipBody(item.body));
        lines.push(
          `- ${item.thingId} [${item.kind}] u/${item.author}: ${head}` +
            (item.reportReasons.length > 0 ? ` | reports: ${frameUntrusted(item.reportReasons.join("; "))}` : ""),
        );
      }
    }
    return {
      data: {
        subreddit: input.subreddit,
        view,
        items: budgeted.items,
        nextCursor: encodeCursor(result.after),
        ...budget,
      },
      text: lines.join("\n"),
    };
  },
});

function clipBody(body: string | undefined): string {
  if (body === undefined) return "(no body)";
  return body.length > 120 ? `${body.slice(0, 120)}...` : body;
}
