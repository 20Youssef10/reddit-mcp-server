import { z } from "zod";
import { annotationsFor, defineTool, HUMAN_CONFIRMATION_NOTE } from "../define.js";
import { DistinguishHowSchema, ThingIdSchema } from "../../util/validation.js";

/** FR-05: distinguish (and optionally sticky) a mod's own comment (Appendix A.4). */
export const modDistinguishTool = defineTool({
  name: "reddit_mod_distinguish",
  title: "Distinguish a comment as mod",
  description:
    "Distinguishes (or undistinguishes) a comment authored by the authorised user as a moderator — " +
    "the green [M] tag. Optionally makes it a sticky comment on the post. Audit-logged. " +
    HUMAN_CONFIRMATION_NOTE,
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modposts"],
  profile: "full",
  annotations: annotationsFor("toggle"),
  inputSchema: z.object({
    thing_id: ThingIdSchema.describe("Fullname of your own comment (t1_...)"),
    how: DistinguishHowSchema.describe("yes = distinguish, no = undistinguish, admin = admin distinction"),
    sticky: z.boolean().optional().describe("Sticky the comment (only with how=yes; top-level comments only)"),
  }),
  outputSchema: z.object({
    thingId: z.string(),
    distinguished: z.boolean(),
    sticky: z.boolean(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    const sticky = input.sticky ?? false;
    await ctx.reddit.distinguish(input.thing_id, input.how, sticky);
    return {
      data: { thingId: input.thing_id, distinguished: input.how !== "no", sticky },
      text: `${input.how === "no" ? "Undistinguished" : "Distinguished"} ${input.thing_id}${sticky && input.how !== "no" ? " (sticky)" : ""}.`,
    };
  },
});
