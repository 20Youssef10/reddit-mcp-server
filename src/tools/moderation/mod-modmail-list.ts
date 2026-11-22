import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import { CursorSchema, ListingLimitSchema, ModmailStateSchema, SubredditNameSchema } from "../../util/validation.js";
import { modmailConversationView, ModmailConversationViewSchema } from "../views.js";
import { applyByteBudget, jsonSize } from "../../services/budget.js";
import { UNTRUSTED_CONTENT_BANNER } from "../../util/text.js";

/** FR-05: new-modmail conversations (Appendix A.4). */
export const modModmailListTool = defineTool({
  name: "reddit_mod_modmail_list",
  title: "List modmail conversations",
  description:
    "Returns recent new-modmail conversations for a subreddit the authorised user moderates, " +
    "optionally filtered by state (new, inprogress, archived, notifications...). " +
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
    cursor: CursorSchema.optional().describe("Reserved for future pagination"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    conversations: z.array(ModmailConversationViewSchema),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.listingDefaultLimit;
    const result = await ctx.reddit.getModmail(input.subreddit, {
      limit,
      state: input.state,
    });
    const views = result.items.map((c) => modmailConversationView(c, ctx.config.budgets.bodyMaxChars));
    const budgeted = applyByteBudget(views, ctx.config.budgets.structuredMaxBytes, jsonSize);
    const lines = [UNTRUSTED_CONTENT_BANNER];
    if (budgeted.items.length === 0) {
      lines.push("No modmail conversations.");
    } else {
      for (const conversation of budgeted.items) {
        lines.push(`- [${conversation.id}] ${conversation.subject ?? "(no subject)"} (${conversation.messages.length} messages, last update ${conversation.lastUpdated ?? "?"})`);
      }
    }
    return {
      data: { subreddit: input.subreddit, conversations: budgeted.items },
      text: lines.join("\n"),
    };
  },
});
