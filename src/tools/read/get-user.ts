import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import { UsernameSchema } from "../../util/validation.js";
import { userView } from "../views.js";

/** FR-02: user profile (Appendix A.1). */
export const getUserTool = defineTool({
  name: "reddit_get_user",
  title: "Get user profile",
  description:
    "Returns a Reddit user's profile: karma breakdown, account creation date, moderator/employee status, and verified-human flag. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: false,
  requiredScopes: ["read"],
  profile: "minimal",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    username: UsernameSchema.describe("Reddit username without u/ prefix"),
  }),
  outputSchema: z.object({
    username: z.string(),
    linkKarma: z.number(),
    commentKarma: z.number(),
    createdAt: z.string().optional(),
    isMod: z.boolean().optional(),
    isEmployee: z.boolean().optional(),
    isVerifiedHuman: z.boolean().optional(),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const user = await ctx.reddit.getUserProfile(input.username);
    const view = userView(user);
    const flags = [
      user.isMod ? "moderator" : undefined,
      user.isEmployee ? "Reddit staff" : undefined,
      user.isVerifiedHuman ? "verified human" : undefined,
    ].filter(Boolean);
    return {
      data: view,
      text: `u/${user.username} — ${user.linkKarma} link karma, ${user.commentKarma} comment karma, member since ${user.createdAt.slice(0, 10)}${flags.length > 0 ? ` (${flags.join(", ")})` : ""}.`,
    };
  },
});
