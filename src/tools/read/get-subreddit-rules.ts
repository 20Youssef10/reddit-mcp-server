import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import { SubredditNameSchema } from "../../util/validation.js";
import { renderRule } from "../views.js";

/** FR-02: community rules (Appendix A.1). */
export const getSubredditRulesTool = defineTool({
  name: "reddit_get_subreddit_rules",
  title: "Get subreddit rules",
  description:
    "Returns the community rules of a subreddit (the report reasons and posting norms). " +
    "Use it before posting or commenting to check requirements. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: false,
  requiredScopes: ["read"],
  profile: "standard",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe("Subreddit name"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    rules: z.array(
      z.object({
        shortName: z.string(),
        description: z.string().optional(),
        violationReason: z.string().optional(),
      }),
    ),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const rules = await ctx.reddit.getSubredditRules(input.subreddit);
    const text =
      rules.length === 0
        ? `r/${input.subreddit} has no community rules.`
        : `Rules of r/${input.subreddit}:\n${rules.map(renderRule).join("\n")}`;
    return { data: { subreddit: input.subreddit, rules }, text };
  },
});
