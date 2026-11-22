import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import {
  CursorSchema,
  ListingLimitSchema,
  UserContentKindSchema,
  UsernameSchema,
} from "../../util/validation.js";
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

/** FR-02: a user's posts / comments / overview (Appendix A.1). */
export const getUserContentTool = defineTool({
  name: "reddit_get_user_content",
  title: "Get user content",
  description:
    "Returns a user's recent posts, comments, or an overview mixing both. " +
    "Use it to review someone's activity before moderating or replying. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: false,
  requiredScopes: ["read"],
  profile: "standard",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    username: UsernameSchema.describe("Reddit username without u/ prefix"),
    kind: UserContentKindSchema.optional().describe("Which content (default overview)"),
    limit: ListingLimitSchema.optional().describe("Page size (default 25)"),
    cursor: CursorSchema.optional().describe("Pagination cursor from a previous call"),
  }),
  outputSchema: z.object({
    username: z.string(),
    kind: z.string(),
    items: z.array(UserContentItemSchema),
    nextCursor: z.string().optional(),
    omittedNsfw: z.number().optional(),
    ...outputBudgetFields,
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.listingDefaultLimit;
    const kind = input.kind ?? "overview";
    const result = await ctx.reddit.getUserContent(input.username, kind, {
      limit,
      after: decodeCursor(input.cursor),
    });
    const kept = result.items.filter(
      (item) => item.kind !== "post" || ctx.nsfw.includesInListing(item.post.nsfw),
    );
    const omittedNsfw = result.items.length - kept.length;
    const views = kept.map((item) => userContentView(item, ctx.config.budgets.bodyMaxChars));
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
    const note = ctx.nsfw.listingNote(omittedNsfw);
    const lines = [UNTRUSTED_CONTENT_BANNER];
    if (note) lines.push(`${note}.`);
    const budgetLine = renderBudgetLine(budget);
    if (budgetLine !== undefined) lines.push(budgetLine);
    if (budgeted.items.length === 0) lines.push("No content returned.");
    return {
      data: {
        username: input.username,
        kind,
        items: budgeted.items,
        nextCursor: encodeCursor(result.after),
        omittedNsfw: omittedNsfw > 0 ? omittedNsfw : undefined,
        ...budget,
      },
      text: lines.join("\n"),
    };
  },
});
