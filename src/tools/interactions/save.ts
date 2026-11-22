import { z } from "zod";
import { defineTool } from "../define.js";
import { ThingIdSchema } from "../../util/validation.js";

/** FR-04: save a post/comment (Appendix A.3). */
export const saveTool = defineTool({
  name: "reddit_save",
  title: "Save a post or comment",
  description:
    "Saves a post or comment to the authorised user's saved list (see reddit_get_my_saved). " +
    "Audit-logged.",
  domain: "interactions",
  gate: "interactions",
  requiresUserAuth: true,
  requiredScopes: ["save"],
  profile: "standard",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    thing_id: ThingIdSchema.describe("Fullname of the post/comment to save"),
    category: z.string().max(50).optional().describe("Optional saved-category name"),
  }),
  outputSchema: z.object({
    thingId: z.string(),
    saved: z.boolean(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.save(input.thing_id, input.category);
    return { data: { thingId: input.thing_id, saved: true }, text: `Saved ${input.thing_id}.` };
  },
});
