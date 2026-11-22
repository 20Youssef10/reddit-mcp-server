import { z } from "zod";
import { defineTool } from "../define.js";
import { BodyTextSchema, MessageSubjectSchema, UsernameSchema } from "../../util/validation.js";

/**
 * FR-03: DM to a redditor (Appendix A.2). Separate REDDIT_ENABLE_MESSAGES gate
 * per the Responsible Builder Policy's consent requirement for private
 * communications; 10 msgs/hour cap; explicit recipient confirmation.
 */
export const sendMessageTool = defineTool({
  name: "reddit_send_message",
  title: "Send a private message",
  description:
    "Sends a private message from the authorised user to a redditor. " +
    "POLICY: Reddit requires the recipient's explicit consent for private communications — verify the human " +
    "has confirmed the recipient and the content before calling. Requires confirm=true. " +
    "Safeguards: max 10 messages/hour, minimum 15s spacing, audit-logged.",
  domain: "write",
  gate: "messages",
  requiresUserAuth: true,
  requiredScopes: ["privatemessages"],
  profile: "full",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: z.object({
    to: UsernameSchema.describe("Recipient username without u/ prefix"),
    subject: MessageSubjectSchema.describe("Message subject"),
    text: BodyTextSchema.describe("Message body (Markdown)"),
    confirm: z.literal(true).describe("Must be true — signals the human confirmed the recipient consented to this private message"),
  }),
  outputSchema: z.object({
    sent: z.boolean(),
    to: z.string(),
  }),
  mutating: true,
  safeguard: "message",
  handler: async (input, ctx) => {
    await ctx.reddit.sendMessage({ to: input.to, subject: input.subject, text: input.text });
    return {
      data: { sent: true, to: input.to },
      text: `Private message sent to u/${input.to}.`,
    };
  },
});
