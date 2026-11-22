import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import { CursorSchema, ListingLimitSchema, ModmailStateSchema, SubredditNameSchema } from "../../util/validation.js";
import {
  modmailConversationView,
  ModmailConversationViewSchema,
  outputBudget,
  outputBudgetFields,
  renderBudgetLine,
} from "../views.js";
import { applyByteBudget, jsonSize } from "../../services/budget.js";
import { frameUntrusted, UNTRUSTED_CONTENT_BANNER } from "../../util/text.js";

/** FR-05: new-modmail conversations (Appendix A.4). */
export const modModmailListTool = defineTool({
  name: "reddit_mod_modmail_list",
  title: "List modmail conversations",
  description:
    "Returns recent new-modmail conversations for a subreddit the authorised user moderates, " +
    "optionally filtered by state (new, inprogress, archived, notifications...). " +
    "A cursor can be supplied for best-effort paging, but this endpoint returns no next cursor " +
    "(no nextCursor field is produced); callers cannot reliably paginate beyond the first page. " +
    "Reply with reddit_mod_modmail_reply. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modmail"],
  profile: "full",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe("Subreddit you moderate"),
    state: ModmailStateSchema.optional().describe("Conversation state filter (default all)"),
    limit: ListingLimitSchema.optional().describe("How many conversations (default 25, max 100)"),
    cursor: CursorSchema.optional().describe(
      "Best-effort `after` anchor for paging; this endpoint returns no next cursor",
    ),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    conversations: z.array(ModmailConversationViewSchema),
    ...outputBudgetFields,
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.listingDefaultLimit;
    const result = await ctx.reddit.getModmail(input.subreddit, {
      limit,
      state: input.state,
      // Best-effort: forwarded as Reddit's `after` query param; the endpoint
      // does not return a cursor, so no nextCursor is invented (V2).
      after: input.cursor,
    });
    const views = result.items.map((c) => modmailConversationView(c, ctx.config.budgets.bodyMaxChars));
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
      lines.push("No modmail conversations.");
    } else {
      for (const conversation of budgeted.items) {
        // F-03: modmail subjects are user-authored — frame as data.
        const subject = conversation.subject ? frameUntrusted(conversation.subject) : "(no subject)";
        lines.push(`- [${conversation.id}] ${subject} (${conversation.messages.length} messages, last update ${conversation.lastUpdated ?? "?"})`);
      }
    }
    return {
      data: { subreddit: input.subreddit, conversations: budgeted.items, ...budget },
      text: lines.join("\n"),
    };
  },
});
