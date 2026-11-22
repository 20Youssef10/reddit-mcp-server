import { z } from "zod";
import { defineTool } from "../define.js";
import { BodyTextSchema } from "../../util/validation.js";

/** FR-05: reply to a modmail conversation (Appendix A.4). */
export const modModmailReplyTool = defineTool({
  name: "reddit_mod_modmail_reply",
  title: "Reply to modmail",
  description:
    "Replies to a new-modmail conversation in a subreddit the authorised user moderates. " +
    "With is_internal=true the reply is visible to moderators only (never sent to the user). Audit-logged.",
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modmail"],
  profile: "full",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: z.object({
    conversation_id: z.string().min(1).max(64).describe("Modmail conversation id from reddit_mod_modmail_list"),
    body: BodyTextSchema.describe("Reply body (Markdown)"),
    is_internal: z.boolean().optional().describe("Post as a moderator-only internal note (default false)"),
  }),
  outputSchema: z.object({
    conversationId: z.string(),
    replied: z.boolean(),
    internal: z.boolean(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    const internal = input.is_internal ?? false;
    const result = await ctx.reddit.replyModmail(input.conversation_id, input.body, internal);
    return {
      data: { conversationId: result.conversationId, replied: true, internal },
      text: `Replied to modmail ${input.conversation_id}${internal ? " (internal note)" : ""}.`,
    };
  },
});
