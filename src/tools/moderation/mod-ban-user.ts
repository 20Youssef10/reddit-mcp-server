import { z } from "zod";
import { defineTool } from "../define.js";
import { BanDurationDaysSchema, SubredditNameSchema, UsernameSchema } from "../../util/validation.js";

/**
 * FR-05: ban a user (Appendix A.4, DE annotation, scope verify-marked).
 * Ban is a high-impact, user-facing action: explicit confirm=true required
 * in addition to client-side approval; every field audited.
 */
export const modBanUserTool = defineTool({
  name: "reddit_mod_ban_user",
  title: "Ban a user",
  description:
    "Bans a user from a subreddit the authorised user moderates. High-impact action: requires confirm=true, " +
    "and only call it when the human has explicitly decided to ban this user for a stated reason. " +
    "Audit-logged with all parameters.",
  domain: "moderation",
  gate: "mod",
  requiresUserAuth: true,
  requiredScopes: ["modcontributors"],
  profile: "full",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe("Subreddit you moderate"),
    username: UsernameSchema.describe("User to ban"),
    reason: z.string().max(300).optional().describe("Ban reason shown to other moderators"),
    note: z.string().max(300).optional().describe("Private mod note"),
    message_to_user: z.string().max(1_000).optional().describe("Optional message sent to the banned user"),
    days: BanDurationDaysSchema.optional().describe("Ban duration in days; omit for permanent"),
    confirm: z.literal(true).describe("Must be true — signals the human explicitly confirmed this ban"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    username: z.string(),
    banned: z.boolean(),
    durationDays: z.number().optional(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.banUser({
      subreddit: input.subreddit,
      username: input.username,
      durationDays: input.days,
      reason: input.reason,
      note: input.note,
      messageToUser: input.message_to_user,
    });
    return {
      data: {
        subreddit: input.subreddit,
        username: input.username,
        banned: true,
        durationDays: input.days,
      },
      text: `Banned u/${input.username} from r/${input.subreddit}${input.days ? ` for ${input.days} days` : " permanently"}.`,
    };
  },
});
