import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import { SubredditNameSchema } from "../../util/validation.js";
import { subredditView } from "../views.js";
import { formatCount } from "../../util/text.js";

/** FR-02: subreddit metadata (Appendix A.1). */
export const getSubredditTool = defineTool({
  name: "reddit_get_subreddit",
  title: "Get subreddit info",
  description:
    "Returns metadata about a subreddit: title, subscriber and active-user counts, NSFW flag, quarantine status, and a short description. " +
    "Use it before posting or when you need basic facts about a community. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: false,
  requiredScopes: ["read"],
  profile: "minimal",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    subreddit: SubredditNameSchema.describe('Subreddit name, e.g. "MachineLearning"'),
  }),
  outputSchema: z.object({
    name: z.string(),
    title: z.string().optional(),
    subscribers: z.number().optional(),
    activeUsers: z.number().optional(),
    nsfw: z.boolean(),
    quarantined: z.boolean(),
    description: z.string().optional(),
    url: z.string().optional(),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const sub = await ctx.reddit.getSubreddit(input.subreddit);
    const view = subredditView(sub);
    const bits = [
      `r/${sub.name}`,
      sub.title ? `“${sub.title}”` : undefined,
      sub.subscribers !== undefined ? `${formatCount(sub.subscribers)} subscribers` : undefined,
      sub.activeUsers !== undefined ? `${formatCount(sub.activeUsers)} active` : undefined,
      sub.nsfw ? "NSFW" : undefined,
      sub.quarantined ? "quarantined" : undefined,
    ].filter(Boolean);
    const description = sub.description ? `\n${sub.description}` : "";
    return { data: view, text: `${bits.join(" | ")}${description}` };
  },
});
