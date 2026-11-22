import { z } from "zod";
import { defineTool } from "../define.js";
import { SubredditNameSchema, UsernameSchema } from "../../util/validation.js";

/** FR-05: mute modmail from a user (Appendix A.4, DE annotation, 3-day mute). */
export const modMuteUserTool = defineTool({
  name: "reddit_mod_mute_user",
  title: "Mute a user in modmail",
  description:
    "Mutes a user from modmail for 72 hours in a subreddit the authorised user moderates " +
    "(use when a user is abusive in modmail). Audit-logged.",
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modcontributors"],
  profile: "full",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe("Subreddit you moderate"),
    username: UsernameSchema.describe("User to mute"),
    note: z.string().max(300).optional().describe("Private mod note explaining the mute"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    username: z.string(),
    muted: z.boolean(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.muteUser(input.subreddit, input.username, input.note);
    return {
      data: { subreddit: input.subreddit, username: input.username, muted: true },
      text: `Muted u/${input.username} in r/${input.subreddit} modmail for 72 hours.`,
    };
  },
});
