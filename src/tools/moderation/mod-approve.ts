import { z } from "zod";
import { defineTool } from "../define.js";
import { ThingIdSchema } from "../../util/validation.js";

/** FR-05: approve a modqueue item (Appendix A.4). */
export const modApproveTool = defineTool({
  name: "reddit_mod_approve",
  title: "Approve content",
  description:
    "Approves a reported or queued post/comment in a subreddit the authorised user moderates, " +
    "confirming it complies with the rules. Audit-logged.",
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modposts"],
  profile: "full",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    thing_id: ThingIdSchema.describe("Fullname of the post/comment to approve"),
  }),
  outputSchema: z.object({
    thingId: z.string(),
    approved: z.boolean(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.approve(input.thing_id);
    return { data: { thingId: input.thing_id, approved: true }, text: `Approved ${input.thing_id}.` };
  },
});
