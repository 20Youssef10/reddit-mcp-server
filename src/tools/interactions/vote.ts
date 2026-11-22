import { z } from "zod";
import { defineTool } from "../define.js";
import { ThingIdSchema, VoteDirectionSchema } from "../../util/validation.js";

/**
 * FR-04: cast a vote (Appendix A.3). Policy edge case (§11.7): automated
 * voting can be classified as vote manipulation — hence the independent
 * interaction gate, a mandatory confirm=true, user-initiated-only wording,
 * and per-call audit. Residual risk documented in README.
 */
export const voteTool = defineTool({
  name: "reddit_vote",
  title: "Vote on a post or comment",
  description:
    "Casts an upvote, downvote, or clears the authorised user's vote on a post or comment. " +
    "POLICY: only call this when the human explicitly asks to vote on this exact item — never on your own " +
    "initiative and never in bulk; automated voting violates Reddit's Responsible Builder Policy. " +
    "Requires confirm=true. Audit-logged.",
  domain: "interactions",
  gate: "interactions",
  requiresUserAuth: true,
  requiredScopes: ["vote"],
  profile: "full",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    thing_id: ThingIdSchema.describe("Fullname of the post/comment to vote on"),
    direction: VoteDirectionSchema.describe("up, down, or clear (remove the vote)"),
    confirm: z.literal(true).describe("Must be true — signals the human explicitly requested this vote"),
  }),
  outputSchema: z.object({
    thingId: z.string(),
    direction: z.string(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.vote(input.thing_id, input.direction);
    return {
      data: { thingId: input.thing_id, direction: input.direction },
      text: `Vote '${input.direction}' recorded on ${input.thing_id}.`,
    };
  },
});
