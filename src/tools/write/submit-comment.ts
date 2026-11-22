import { z } from "zod";
import { defineTool } from "../define.js";
import { BodyTextSchema, ThingIdSchema } from "../../util/validation.js";

/** FR-03: comment on a post or reply to a comment (Appendix A.2; cap: 30/hour). */
export const submitCommentTool = defineTool({
  name: "reddit_submit_comment",
  title: "Submit a comment",
  description:
    "Comments on a post (parent_id = t3_...) or replies to a comment (parent_id = t1_...) as the authorised user. " +
    "Safeguards: max 30 comments/hour, minimum 15s between content-creating actions, audit-logged.",
  domain: "write",
  gate: "write",
  requiresUserAuth: true,
  requiredScopes: ["submit"],
  profile: "standard",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: z.object({
    parent_id: ThingIdSchema.describe("Post or comment fullname to reply to (t3_... or t1_...)"),
    text: BodyTextSchema.describe("Comment body (Markdown)"),
  }),
  outputSchema: z.object({
    thingId: z.string().describe("Created comment fullname (t1_...)"),
    url: z.string().optional(),
  }),
  mutating: true,
  safeguard: "comment",
  handler: async (input, ctx) => {
    const ref = await ctx.reddit.submitComment(input.parent_id, input.text);
    return {
      data: { thingId: ref.thingId, url: ref.url },
      text: `Comment added: ${ref.url ?? ref.thingId}`,
    };
  },
});
