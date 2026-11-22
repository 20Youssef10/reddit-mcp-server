import { z } from "zod";
import { defineTool } from "../define.js";
import { SubredditNameSchema } from "../../util/validation.js";

/** FR-04: subscribe to a subreddit (Appendix A.3). */
export const subscribeTool = defineTool({
  name: "reddit_subscribe",
  title: "Subscribe to a subreddit",
  description:
    "Subscribes the authorised user to a subreddit. Audit-logged.",
  domain: "interactions",
  gate: "interactions",
  requiresUserAuth: true,
  requiredScopes: ["subscribe"],
  profile: "standard",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe("Subreddit to subscribe to"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    subscribed: z.boolean(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.subscribe(input.subreddit);
    return {
      data: { subreddit: input.subreddit, subscribed: true },
      text: `Subscribed to r/${input.subreddit}.`,
    };
  },
});
