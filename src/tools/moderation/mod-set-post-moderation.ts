import { z } from "zod";
import { defineTool } from "../define.js";
import { ThingIdSchema } from "../../util/validation.js";

/**
 * FR-05: post-state moderation — lock, sticky, NSFW, spoiler flags
 * (Appendix A.4; the 13th moderation tool combining the three state groups).
 */
export const modSetPostModerationTool = defineTool({
  name: "reddit_mod_set_post_moderation",
  title: "Set post moderation state",
  description:
    "Changes moderation state of a post in a subreddit the authorised user moderates: lock/unlock comments, " +
    "pin/unpin as a sticky, or set/clear the NSFW and spoiler flags. Only the flags you pass are changed. " +
    "Audit-logged.",
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modposts", "modconfig"],
  profile: "full",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z
    .object({
      thing_id: ThingIdSchema.describe("Fullname of the post (t3_...)"),
      locked: z.boolean().optional().describe("Lock or unlock commenting on the post"),
      sticky: z.boolean().optional().describe("Pin or unpin the post as a subreddit sticky"),
      nsfw: z.boolean().optional().describe("Set or clear the 18+ flag"),
      spoiler: z.boolean().optional().describe("Set or clear the spoiler flag"),
    })
    .refine(
      (v) => v.locked !== undefined || v.sticky !== undefined || v.nsfw !== undefined || v.spoiler !== undefined,
      "Provide at least one state flag (locked, sticky, nsfw, spoiler)",
    ),
  outputSchema: z.object({
    thingId: z.string(),
    applied: z.array(z.string()),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.setPostState({
      thingId: input.thing_id,
      locked: input.locked,
      sticky: input.sticky,
      nsfw: input.nsfw,
      spoiler: input.spoiler,
    });
    const applied: string[] = [];
    if (input.locked !== undefined) applied.push(`locked=${input.locked}`);
    if (input.sticky !== undefined) applied.push(`sticky=${input.sticky}`);
    if (input.nsfw !== undefined) applied.push(`nsfw=${input.nsfw}`);
    if (input.spoiler !== undefined) applied.push(`spoiler=${input.spoiler}`);
    return {
      data: { thingId: input.thing_id, applied },
      text: `Applied to ${input.thing_id}: ${applied.join(", ")}.`,
    };
  },
});
