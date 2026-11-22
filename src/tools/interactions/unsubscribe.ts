import { z } from "zod";
import { defineTool } from "../define.js";
import { SubredditNameSchema } from "../../util/validation.js";

/** FR-04: unsubscribe (Appendix A.3, ID annotation). */
export const unsubscribeTool = defineTool({
  name: "reddit_unsubscribe",
  title: "Unsubscribe from a subreddit",
  description:
    "Removes the authorised user's subscription to a subreddit. Audit-logged.",
  domain: "interactions",
  gate: "interactions",
  requiresUserAuth: true,
  requiredScopes: ["subscribe"],
  profile: "standard",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe("Subreddit to unsubscribe from"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    subscribed: z.boolean(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.unsubscribe(input.subreddit);
    return {
      data: { subreddit: input.subreddit, subscribed: false },
      text: `Unsubscribed from r/${input.subreddit}.`,
    };
  },
});
