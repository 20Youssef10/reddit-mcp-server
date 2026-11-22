import { z } from "zod";
import { defineTool, UNTRUSTED_CONTENT_WARNING } from "../define.js";
import {
  Base36IdSchema,
  CommentDepthSchema,
  CommentLimitSchema,
  CommentSortSchema,
} from "../../util/validation.js";
import { decodeMoreChildrenToken, encodeMoreChildrenToken } from "../../util/pagination.js";
import { NSFW_ASK_INPUT_DESCRIPTION } from "../../services/nsfw.js";
import { budgetCommentTree, jsonSize, applyByteBudget } from "../../services/budget.js";
import {
  commentView,
  CommentViewSchema,
  renderCommentTree,
  outputBudget,
  outputBudgetFields,
  renderBudgetLine,
} from "../views.js";
import { UNTRUSTED_CONTENT_BANNER } from "../../util/text.js";

/**
 * FR-02 / FR-09 / C2: comment tree with budgets (Appendix A.1).
 *
 * Reddit comment trees expose "more" placeholders for comments that are not in
 * the first page. They are now countable and, when `load_more` is opted into,
 * loadable through capped /api/morechildren batches. Whatever cannot be loaded
 * in one call is surfaced as an opaque `moreChildren` continuation token.
 * The default path makes no extra requests and keeps the prior behaviour.
 * Size is still governed by limit (<=100), depth (default 6, maximum 10) and
 * the structured byte budget, with explicit omission counts.
 */
export const getCommentsTool = defineTool({
  name: "reddit_get_comments",
  title: "Get post comments",
  description:
    "Returns the comment tree of a Reddit post (default: 100 comments, depth 6 (maximum 10), bodies capped at 500 chars). " +
    "Omitted comments are reported in a count; hidden 'more' replies can be loaded by passing load_more=true, " +
    "or by passing the opaque moreChildren continuation to load the next capped slice. " +
    "NSFW thread bodies are withheld unless allowNsfw is true (policy: ask). " +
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
    depth: CommentDepthSchema.optional().describe("Max tree depth (default 6, maximum 10)"),
    allow_nsfw: z.boolean().optional().describe(NSFW_ASK_INPUT_DESCRIPTION),
    load_more: z
      .boolean()
      .optional()
      .describe("Opt in to loading hidden 'more' replies (capped batches; default false)"),
    more_children: z
      .string()
      .optional()
      .describe("Opaque moreChildren continuation from a previous result; loads the next capped slice"),
  }),
  outputSchema: z.object({
    postId: z.string(),
    subreddit: z.string(),
    comments: z.array(CommentViewSchema),
    includedCount: z.number(),
    ...outputBudgetFields,
    omittedCount: z.number(),
    nsfwWithheld: z.boolean().optional(),
    /** Opaque token for the remaining hidden comments (absent when none remain). */
    moreChildren: z.string().optional(),
    /** How many further comments the continuation can load. */
    moreChildrenCount: z.number().optional(),
  }),
  mutating: false,
  handler: async (input, ctx) => {
    const limit = input.limit ?? ctx.config.budgets.commentDefaultLimit;
    const depth = input.depth ?? ctx.config.budgets.commentDefaultDepth;
    const continuation = decodeMoreChildrenToken(input.more_children);
    const thread = await ctx.reddit.getThread(undefined, input.post_id, {
      commentLimit: limit,
      commentDepth: Math.min(depth, ctx.config.budgets.commentMaxDepth),
      sort: input.sort ?? "best",
      loadMore: input.load_more === true,
      moreChildrenIds: continuation,
    });
    const withheld = !ctx.nsfw.allowsContent(thread.post.nsfw, input.allow_nsfw);
    // Budgets still apply to deep-loaded comments: comment count, body cap and
    // structured byte cap are all enforced exactly as before (C2 hard bounds).
    const budgeted = budgetCommentTree(thread.comments, limit, ctx.config.budgets.bodyMaxChars);
    const bodyCap = withheld ? 0 : ctx.config.budgets.bodyMaxChars;
    const views = budgeted.comments.map((comment) => commentView(comment, Math.max(bodyCap, 1)));
    const trimmed = applyByteBudget(views, ctx.config.budgets.structuredMaxBytes, jsonSize);
    const omittedCount = budgeted.omitted + thread.omittedCount;
    const budget = outputBudget({
      truncated: trimmed.truncated || budgeted.omitted > 0 || budgeted.truncatedBody,
      omittedCount,
      reason: trimmed.truncated ? "byte" : budgeted.omitted > 0 ? "count" : undefined,
      applied: {
        commentMaxLimit: ctx.config.budgets.commentMaxLimit,
        commentMaxDepth: ctx.config.budgets.commentMaxDepth,
        bodyMaxChars: ctx.config.budgets.bodyMaxChars,
        structuredMaxBytes: ctx.config.budgets.structuredMaxBytes,
      },
    });
    const moreChildren = encodeMoreChildrenToken(thread.moreChildrenIds);
    const lines = [UNTRUSTED_CONTENT_BANNER];
    if (withheld) lines.push("NSFW thread: comment bodies withheld by policy (re-run with allow_nsfw=true if the human consents).");
    const budgetLine = renderBudgetLine(budget);
    if (budgetLine !== undefined) lines.push(budgetLine);
    if (thread.loadedMoreCount !== undefined && thread.loadedMoreCount > 0) {
      lines.push(`Loaded ${thread.loadedMoreCount} more comments via /api/morechildren.`);
    }
    lines.push(`${budgeted.included} comments shown, ${omittedCount} omitted.`);
    if (moreChildren !== undefined) {
      lines.push(
        `Pass load_more / the moreChildren continuation to load ${thread.moreChildrenCount} more comments.`,
      );
    }
    if (trimmed.items.length > 0) lines.push(renderCommentTree(trimmed.items));
    return {
      data: {
        postId: thread.post.id,
        subreddit: thread.post.subreddit,
        comments: trimmed.items,
        includedCount: budgeted.included,
        ...budget,
        omittedCount,
        nsfwWithheld: withheld || undefined,
        moreChildren,
        moreChildrenCount: thread.moreChildrenCount,
      },
      text: lines.join("\n"),
    };
  },
});
