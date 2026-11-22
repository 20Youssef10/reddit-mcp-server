import { z } from "zod";
import { annotationsFor, defineTool, HUMAN_CONFIRMATION_NOTE } from "../define.js";
import { ThingIdSchema } from "../../util/validation.js";

/** FR-05: remove (optionally as spam) (Appendix A.4, DE annotation). */
export const modRemoveTool = defineTool({
  name: "reddit_mod_remove",
  title: "Remove content",
  description:
    "Removes a post or comment in a subreddit the authorised user moderates. With spam=true the content is " +
    "also flagged as spam. Removal is publicly visible and reversible only by re-approving. Audit-logged. " +
    HUMAN_CONFIRMATION_NOTE,
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modposts"],
  profile: "full",
  annotations: annotationsFor("remove"),
  inputSchema: z.object({
    thing_id: ThingIdSchema.describe("Fullname of the post/comment to remove"),
    spam: z.boolean().optional().describe("Also flag the content as spam (default false)"),
  }),
  outputSchema: z.object({
    thingId: z.string(),
    removed: z.boolean(),
    spam: z.boolean(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    const spam = input.spam ?? false;
    await ctx.reddit.remove(input.thing_id, spam);
    return {
      data: { thingId: input.thing_id, removed: true, spam },
      text: `Removed ${input.thing_id}${spam ? " (as spam)" : ""}.`,
    };
  },
});
