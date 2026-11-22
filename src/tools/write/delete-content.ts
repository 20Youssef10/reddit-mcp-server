import { z } from "zod";
import { defineTool } from "../define.js";
import { ThingIdSchema } from "../../util/validation.js";

/**
 * FR-03: delete own post/comment (Appendix A.2, DE annotation).
 * Deletion on Reddit is irreversible — the tool therefore requires an
 * explicit confirm=true input in addition to client-side approval.
 */
export const deleteContentTool = defineTool({
  name: "reddit_delete_content",
  title: "Delete own content",
  description:
    "PERMANENTLY deletes a post or comment authored by the authorised user. This cannot be undone. " +
    "Requires confirm=true — only call it when the human has explicitly asked to delete this exact item. " +
    "Audit-logged.",
  domain: "write",
  gate: "write",
  requiresUserAuth: true,
  requiredScopes: ["edit"],
  profile: "full",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    thing_id: ThingIdSchema.describe("Fullname of the post/comment to delete"),
    confirm: z.literal(true).describe("Must be true — signals explicit human confirmation of this irreversible action"),
  }),
  outputSchema: z.object({
    thingId: z.string(),
    deleted: z.boolean(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.deleteContent(input.thing_id);
    return {
      data: { thingId: input.thing_id, deleted: true },
      text: `Deleted ${input.thing_id}.`,
    };
  },
});
