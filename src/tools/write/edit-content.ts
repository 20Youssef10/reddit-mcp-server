import { z } from "zod";
import { annotationsFor, defineTool, HUMAN_CONFIRMATION_NOTE } from "../define.js";
import { BodyTextSchema, ThingIdSchema } from "../../util/validation.js";

/** FR-03: edit own post/comment body (Appendix A.2). */
export const editContentTool = defineTool({
  name: "reddit_edit_content",
  title: "Edit own content",
  description:
    "Edits the body text of a post or comment authored by the authorised user. " +
    "Safeguards: comment-edit rate cap, minimum 15s spacing, audit-logged. " + HUMAN_CONFIRMATION_NOTE,
  domain: "write",
  gate: "write",
  requiresUserAuth: true,
  requiredScopes: ["edit"],
  profile: "full",
  annotations: annotationsFor("toggle"),
  inputSchema: z.object({
    thing_id: ThingIdSchema.describe("Fullname of the post/comment to edit (t3_... or t1_...)"),
    text: BodyTextSchema.describe("New body text (Markdown)"),
  }),
  outputSchema: z.object({
    thingId: z.string(),
    url: z.string().optional(),
  }),
  mutating: true,
  safeguard: "edit",
  handler: async (input, ctx) => {
    const ref = await ctx.reddit.editContent(input.thing_id, input.text);
    return {
      data: { thingId: ref.thingId, url: ref.url },
      text: `Edited ${input.thing_id}.`,
    };
  },
});
