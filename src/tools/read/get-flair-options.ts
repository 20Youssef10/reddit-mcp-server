import { z } from "zod";
import { defineTool } from "../define.js";
import { SubredditNameSchema } from "../../util/validation.js";
import { FlairOptionViewSchema } from "../views.js";

/** FR-02: post flair choices for a subreddit, pre-submit (Appendix A.1). */
export const getFlairOptionsTool = defineTool({
  name: "reddit_get_flair_options",
  title: "Get post flair options",
  description:
    "Returns the post flair choices the authorised user can pick in a subreddit, plus their currently selected flair. " +
    "Use it before submitting a post that requires flair.",
  domain: "read",
  requiresUserAuth: true,
  requiredScopes: ["read"],
  profile: "standard",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe("Subreddit name"),
  }),
  outputSchema: z.object({
    subreddit: z.string(),
    options: z.array(FlairOptionViewSchema),
    current: z.object({
      id: z.string().optional(),
      text: z.string().optional(),
    }),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const result = await ctx.reddit.getFlairOptions(input.subreddit);
    const lines =
      result.options.length === 0
        ? [`r/${input.subreddit} offers no post flair choices.`]
        : result.options.map((o) => `- ${o.text ?? "(no text)"} [id=${o.id}]${o.editable ? " (editable)" : ""}`);
    if (result.current.id || result.current.text) {
      lines.push(`Current flair: ${result.current.text ?? "(no text)"}${result.current.id ? ` [id=${result.current.id}]` : ""}`);
    }
    return {
      data: { subreddit: input.subreddit, options: result.options, current: result.current },
      text: lines.join("\n"),
    };
  },
});
