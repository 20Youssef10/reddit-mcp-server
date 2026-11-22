import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import {
  Base36IdSchema,
  CommentDepthSchema,
  CommentLimitSchema,
  CommentSortSchema,
} from "../../util/validation.js";
import { NSFW_ASK_INPUT_DESCRIPTION } from "../../services/nsfw.js";
import { budgetCommentTree, jsonSize, applyByteBudget } from "../../services/budget.js";
import { commentView, CommentViewSchema, renderCommentTree } from "../views.js";
import { UNTRUSTED_CONTENT_BANNER } from "../../util/text.js";

/**
 * FR-02 / FR-09: comment tree with budgets (Appendix A.1).
 *
 * Deviation note (documented in docs/architecture.md): Reddit comment trees
 * do not support `after`-anchor pagination, so no cursor is offered; the
 * size is governed by limit (<=100) and depth (<=6 default) with explicit
 * omission counts. Loading deeper "more" children via /api/morechildren is
 * a documented follow-up.
 */
export const getCommentsTool = defineTool({
  name: "reddit_get_comments",
  title: "Get post comments",
  description:
    "Returns the comment tree of a Reddit post (default: 100 comments, depth 6, bodies capped at 500 chars). " +
    "Omitted comments are reported in a count. NSFW thread bodies are withheld unless allowNsfw is true (policy: ask). " +
    UNTRUSTED_CONTENT_WARNING,
  domain: "read",
  requiresUserAuth: false,
  requiredScopes: ["read"],
  profile: "minimal",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    post_id: Base36IdSchema.describe("Post id without prefix, e.g. 1abcde"),
    sort: CommentSortSchema.optional().describe("Comment sort (default best)"),
    limit: CommentLimitSchema.optional().describe("Max comments (default 100)"),
    depth: CommentDepthSchema.optional().describe("Max tree depth (default 6)"),
    allow_nsfw: z.boolean().optional().describe(NSFW_ASK_INPUT_DESCRIPTION),
  }),
  outputSchema: z.object({
    postId: z.string(),
    subreddit: z.string(),
    comments: z.array(CommentViewSchema),
    includedCount: z.number(),
    omittedCount: z.number(),
    nsfwWithheld: z.boolean().optional(),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.commentDefaultLimit;
    const depth = input.depth ?? ctx.config.budgets.commentDefaultDepth;
    const thread = await ctx.reddit.getThread(undefined, input.post_id, {
      commentLimit: limit,
      commentDepth: Math.min(depth, ctx.config.budgets.commentMaxDepth),
      sort: input.sort ?? "best",
    });
    const withheld = !ctx.nsfw.allowsContent(thread.post.nsfw, input.allow_nsfw);
    const budgeted = budgetCommentTree(thread.comments, limit, ctx.config.budgets.bodyMaxChars);
    const bodyCap = withheld ? 0 : ctx.config.budgets.bodyMaxChars;
    const views = budgeted.comments.map((comment) => commentView(comment, Math.max(bodyCap, 1)));
    const trimmed = applyByteBudget(views, ctx.config.budgets.structuredMaxBytes, jsonSize);
    const lines = [UNTRUSTED_CONTENT_BANNER];
    if (withheld) lines.push("NSFW thread: comment bodies withheld by policy (re-run with allow_nsfw=true if the human consents).");
    if (trimmed.truncated) lines.push("Output trimmed to the size budget; lower the limit for full items.");
    lines.push(`${budgeted.included} comments shown, ${budgeted.omitted + thread.omittedCount} omitted.`);
    if (trimmed.items.length > 0) lines.push(renderCommentTree(trimmed.items));
    return {
      data: {
        postId: thread.post.id,
        subreddit: thread.post.subreddit,
        comments: trimmed.items,
        includedCount: budgeted.included,
        omittedCount: budgeted.omitted + thread.omittedCount,
        nsfwWithheld: withheld || undefined,
      },
      text: lines.join("\n"),
    };
  },
});
