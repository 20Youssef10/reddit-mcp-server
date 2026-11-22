import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import { Base36IdSchema } from "../../util/validation.js";
import { parseRedditPostUrl } from "../../util/validation.js";
import { NSFW_ASK_INPUT_DESCRIPTION } from "../../services/nsfw.js";
import { postDetailView, renderPostDetail } from "../views.js";
import { UNTRUSTED_CONTENT_BANNER } from "../../util/text.js";
import { RedditError } from "../../reddit/errors.js";

/** FR-02: post detail by id or validated reddit.com URL (Appendix A.1, §11.4 SSRF control). */
export const getPostTool = defineTool({
  name: "reddit_get_post",
  title: "Get post details",
  description:
    "Returns full details of one Reddit post, given its id (e.g. 1abcde) or a reddit.com permalink. " +
    "Only reddit.com hosts are accepted for URLs. NSFW bodies are withheld unless allowNsfw is true (policy: ask). " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: false,
  requiredScopes: ["read"],
  profile: "minimal",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z
    .object({
      post_id: Base36IdSchema.optional().describe("Post id without prefix, e.g. 1abcde"),
      url: z.string().url().optional().describe("reddit.com permalink or redd.it short link"),
      allow_nsfw: z.boolean().optional().describe(NSFW_ASK_INPUT_DESCRIPTION),
    })
    .refine((v) => Boolean(v.post_id) !== Boolean(v.url), "Provide exactly one of post_id or url"),
  outputSchema: z.object({
    id: z.string(),
    subreddit: z.string(),
    author: z.string(),
    title: z.string(),
    kind: z.enum(["self", "link"]),
    selftext: z.string().optional(),
    url: z.string().optional(),
    score: z.number(),
    upvoteRatio: z.number().optional(),
    numComments: z.number(),
    createdAt: z.string(),
    edited: z.boolean(),
    permalink: z.string(),
    flair: z.string().optional(),
    nsfw: z.boolean(),
    spoiler: z.boolean(),
    locked: z.boolean(),
    stickied: z.boolean(),
    distinguished: z.string().optional(),
    removed: z.boolean(),
    contentWithheld: z.boolean().optional(),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    let postId = input.post_id;
    let subreddit: string | undefined;
    if (input.url) {
      const parsed = parseRedditPostUrl(input.url);
      if (!parsed) {
        throw new RedditError({
          code: "VALIDATION",
          message: "Not a recognised reddit.com post URL. Use a /r/{sub}/comments/{id} permalink or a redd.it short link.",
        });
      }
      postId = parsed.postId;
      subreddit = parsed.subreddit;
    }
    const thread = await ctx.reddit.getThread(subreddit, postId!, {
      commentLimit: 1,
      commentDepth: 1,
    });
    const post = thread.post;
    const showBody = ctx.nsfw.allowsContent(post.nsfw, input.allow_nsfw);
    const view = postDetailView(post, 4_000, !showBody);
    return {
      data: view,
      text: `${UNTRUSTED_CONTENT_BANNER}\n${renderPostDetail(view)}`,
    };
  },
});
