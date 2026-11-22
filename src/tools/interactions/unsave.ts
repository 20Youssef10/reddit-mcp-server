import { z } from "zod";
import { defineTool } from "../define.js";
import { ThingIdSchema } from "../../util/validation.js";

/** FR-04: remove from saved (Appendix A.3, ID annotation). */
export const unsaveTool = defineTool({
  name: "reddit_unsave",
  title: "Unsave a post or comment",
  description: "Removes a post or comment from the authorised user's saved list. Audit-logged.",
  domain: "interactions",
  gate: "interactions",
  requiresUserAuth: true,
  requiredScopes: ["save"],
  profile: "standard",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    thing_id: ThingIdSchema.describe("Fullname of the post/comment to unsave"),
  }),
  outputSchema: z.object({
    thingId: z.string(),
    saved: z.boolean(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.unsave(input.thing_id);
    return { data: { thingId: input.thing_id, saved: false }, text: `Unsaved ${input.thing_id}.` };
  },
});
