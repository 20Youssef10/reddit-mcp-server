import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import { CursorSchema, ListingLimitSchema } from "../../util/validation.js";
import { decodeCursor, encodeCursor } from "../../util/pagination.js";
import {
  userContentView,
  UserContentItemSchema,
  outputBudget,
  outputBudgetFields,
  renderBudgetLine,
} from "../views.js";
import { applyByteBudget, jsonSize } from "../../services/budget.js";
import { UNTRUSTED_CONTENT_BANNER } from "../../util/text.js";

/** FR-02: user's saved content (Appendix A.1; scope `history` marked verify). */
export const getMySavedTool = defineTool({
  name: "reddit_get_my_saved",
  title: "Get my saved content",
  description:
    "Returns posts and comments the authorised user has saved. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: true,
  requiredScopes: ["history"],
  profile: "standard",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: z.object({
    limit: ListingLimitSchema.optional().describe("Page size (default 25)"),
    cursor: CursorSchema.optional().describe("Pagination cursor from a previous call"),
  }),
  outputSchema: z.object({
    items: z.array(UserContentItemSchema),
    nextCursor: z.string().optional(),
    ...outputBudgetFields,
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.listingDefaultLimit;
    const result = await ctx.reddit.getMySaved({
      limit,
      after: decodeCursor(input.cursor),
    });
    const views = result.items.map((item) => userContentView(item, ctx.config.budgets.bodyMaxChars));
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
    const budgetLine = renderBudgetLine(budget);
    const lines = [UNTRUSTED_CONTENT_BANNER];
    if (budgetLine !== undefined) lines.push(budgetLine);
    lines.push(`${budgeted.items.length} saved item(s) returned.`);
    return {
      data: {
        items: budgeted.items,
        nextCursor: encodeCursor(result.after),
        ...budget,
      },
      text: lines.join("\n"),
    };
  },
});
