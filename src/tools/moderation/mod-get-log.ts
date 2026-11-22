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
import {
  modLogView,
  ModLogViewSchema,
  outputBudget,
  outputBudgetFields,
  renderBudgetLine,
} from "../views.js";
import { applyByteBudget, jsonSize } from "../../services/budget.js";
import { frameUntrusted } from "../../util/text.js";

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
    ...outputBudgetFields,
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
    const budget = outputBudget({
      truncated: budgeted.truncated,
      omittedCount: views.length - budgeted.items.length,
      reason: budgeted.truncated ? "byte" : undefined,
      applied: {
        listingMaxLimit: ctx.config.budgets.listingMaxLimit,
        structuredMaxBytes: ctx.config.budgets.structuredMaxBytes,
      },
    });
    const lines: string[] = [];
    const budgetLine = renderBudgetLine(budget);
    if (budgetLine !== undefined) lines.push(budgetLine);
    if (budgeted.items.length === 0) {
      lines.push("No mod log entries.");
    } else {
      lines.push(
        ...budgeted.items.map((e) => {
          // F-03: action/target/details come from Reddit data and can contain
          // attacker-influenced text — frame each as untrusted data.
          const target = e.targetTitle ? ` on ${frameUntrusted(e.targetTitle)}` : "";
          const details = e.details ? ` (${frameUntrusted(e.details)})` : "";
          return `${e.createdAt} u/${e.mod} — ${frameUntrusted(e.action)}${target}${details}`;
        }),
      );
    }
    return {
      data: {
        subreddit: input.subreddit,
        entries: budgeted.items,
        nextCursor: encodeCursor(result.after),
        ...budget,
      },
      text: lines.join("\n"),
    };
  },
});
