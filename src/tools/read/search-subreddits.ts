import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import { subredditView } from "../views.js";
import { formatCount, UNTRUSTED_CONTENT_BANNER } from "../../util/text.js";

/** FR-02: find subreddits by name/topic (Appendix A.1). */
export const searchSubredditsTool = defineTool({
  name: "reddit_search_subreddits",
  title: "Search subreddits",
  description:
    "Finds subreddits by name or topic. With exact=true it returns only exact name matches. " +
    "Use it to discover communities before listing or posting. " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: false,
  requiredScopes: ["read"],
  profile: "minimal",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    query: z.string().min(1).max(100).describe("Subreddit name or topic"),
    exact: z.boolean().optional().describe("Return exact name matches only (default false)"),
  }),
  outputSchema: z.object({
    query: z.string(),
    exact: z.boolean(),
    subreddits: z.array(
      z.object({
        name: z.string(),
        title: z.string().optional(),
        subscribers: z.number().optional(),
        activeUsers: z.number().optional(),
        nsfw: z.boolean(),
        quarantined: z.boolean(),
        description: z.string().optional(),
        url: z.string().optional(),
      }),
    ),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const found = await ctx.reddit.searchSubreddits(input.query, input.exact ?? false);
    const views = found.slice(0, 25).map(subredditView);
    const lines =
      views.length === 0
        ? [`No subreddits found for “${input.query}”.`]
        : views.map(
            (v) =>
              `r/${v.name}${v.title ? ` — “${v.title}”` : ""}${v.subscribers !== undefined ? ` (${formatCount(v.subscribers)} subs)` : ""}${v.nsfw ? " [NSFW]" : ""}`,
          );
    return {
      data: { query: input.query, exact: input.exact ?? false, subreddits: views },
      text: `${UNTRUSTED_CONTENT_BANNER}\n${lines.join("\n")}`,
    };
  },
});
