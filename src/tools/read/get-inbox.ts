import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import { CursorSchema, InboxBoxSchema, ListingLimitSchema } from "../../util/validation.js";
import { decodeCursor, encodeCursor } from "../../util/pagination.js";
import { messageView, MessageViewSchema, renderMessage } from "../views.js";
import { applyByteBudget, jsonSize } from "../../services/budget.js";
import { UNTRUSTED_CONTENT_BANNER } from "../../util/text.js";

/** FR-02: messages / comment replies / unread (Appendix A.1). */
export const getInboxTool = defineTool({
  name: "reddit_get_inbox",
  title: "Get inbox",
  description:
    "Returns the authorised user's inbox: private messages, comment replies, post replies, or mentions. " +
    "Use box=unread to see only new items. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: true,
  requiredScopes: ["privatemessages"],
  profile: "standard",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: z.object({
    box: InboxBoxSchema.optional().describe("Which box: inbox, unread, or messages (default inbox)"),
    limit: ListingLimitSchema.optional().describe("Page size (default 25)"),
    cursor: CursorSchema.optional().describe("Pagination cursor from a previous call"),
  }),
  outputSchema: z.object({
    box: z.string(),
    messages: z.array(MessageViewSchema),
    nextCursor: z.string().optional(),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.listingDefaultLimit;
    const box = input.box ?? "inbox";
    const result = await ctx.reddit.getInbox(box, {
      limit,
      after: decodeCursor(input.cursor),
    });
    const views = result.items.map((message) => messageView(message, ctx.config.budgets.bodyMaxChars));
    const budgeted = applyByteBudget(views, ctx.config.budgets.structuredMaxBytes, jsonSize);
    const lines = [UNTRUSTED_CONTENT_BANNER];
    lines.push(
      budgeted.items.length === 0
        ? "Inbox is empty."
        : budgeted.items.map((m) => renderMessage(m)).join("\n"),
    );
    return {
      data: { box, messages: budgeted.items, nextCursor: encodeCursor(result.after) },
      text: lines.join("\n"),
    };
  },
});
