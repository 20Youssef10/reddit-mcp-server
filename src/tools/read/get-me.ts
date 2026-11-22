import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";

/** FR-02: identity + karma of the authorised user (Appendix A.1). */
export const getMeTool = defineTool({
  name: "reddit_get_me",
  title: "Get my Reddit identity",
  description:
    "Returns the authorised Reddit account: username, karma breakdown, account age, and status flags. " +
    "Use it to check who the server is acting as. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: true,
  requiredScopes: ["identity"],
  profile: "minimal",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({}),
  outputSchema: z.object({
    username: z.string(),
    linkKarma: z.number(),
    commentKarma: z.number(),
    createdAt: z.string(),
    isMod: z.boolean(),
    isGold: z.boolean(),
    isEmployee: z.boolean(),
    hasVerifiedEmail: z.boolean(),
  }),
  mutating: false,
  handler: async (_input, ctx) => {
    const identity = await ctx.reddit.getMyIdentity();
    return {
      data: identity,
      text: `Logged in as u/${identity.username} — ${identity.linkKarma} link karma, ${identity.commentKarma} comment karma, member since ${identity.createdAt.slice(0, 10)}.`,
    };
  },
});
