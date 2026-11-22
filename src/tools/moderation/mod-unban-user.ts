import { z } from "zod";
import { defineTool } from "../define.js";
import { SubredditNameSchema, UsernameSchema } from "../../util/validation.js";

/** FR-05: lift a ban (Appendix A.4). */
export const modUnbanUserTool = defineTool({
  name: "reddit_mod_unban_user",
  title: "Unban a user",
  description:
    "Lifts a ban for a user in a subreddit the authorised user moderates. Audit-logged.",
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modcontributors"],
  profile: "full",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe("Subreddit you moderate"),
    username: UsernameSchema.describe("User to unban"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    username: z.string(),
    banned: z.boolean(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.unbanUser(input.subreddit, input.username);
    return {
      data: { subreddit: input.subreddit, username: input.username, banned: false },
      text: `Unbanned u/${input.username} from r/${input.subreddit}.`,
    };
  },
});
