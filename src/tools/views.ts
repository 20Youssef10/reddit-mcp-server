/**
 * Shared output view schemas and text renderers for tool results.
 *
 * The `structuredContent` contract for every content tool lives here so the
 * 39 tools stay consistent and thin. Renderers produce the compact text
 * digest (content fields quoted as data, plan §11.6).
 */

import { z } from "zod";
import type {
  Comment,
  MessageItem,
  ModLogEntry,
  ModQueueItem,
  Post,
  SubredditRule,
  SubredditSummary,
  UserContentItem,
  UserSummary,
  BannedUser,
  ModmailConversation,
  ModmailMessage,
} from "../reddit/port.js";
import { clipText, excerpt, formatCount, frameUntrusted } from "../util/text.js";

// ---------------------------------------------------------------------------
// Shared output-budget contract (P1-10)
//
// One fragment for every content/budgeted tool. Spread `outputBudgetFields`
// into an outputSchema (or let the registry add it centrally) and build the
// value with `outputBudget()` so the structured field and the text digest can
// never diverge: `renderBudgetLine()` is the ONE canonical text rendering.
// ---------------------------------------------------------------------------

export const BudgetReasonSchema = z.enum(["byte", "count", "nsfw", "depth"]);
export type BudgetReason = z.infer<typeof BudgetReasonSchema>;

export const AppliedBudgetSchema = z.object({
  listingMaxLimit: z.number().int().nonnegative().optional(),
  commentMaxLimit: z.number().int().nonnegative().optional(),
  commentMaxDepth: z.number().int().nonnegative().optional(),
  bodyMaxChars: z.number().int().nonnegative().optional(),
  structuredMaxBytes: z.number().int().nonnegative().optional(),
});

export const OutputBudgetSchema = z.object({
  /** True only when content was actually cut (byte, count, depth or NSFW). */
  truncated: z.boolean().optional(),
  /** How many items were dropped by the cut that set `truncated`. */
  omittedCount: z.number().int().nonnegative().optional(),
  /** Primary cause of the cut. */
  reason: BudgetReasonSchema.optional(),
  /** Effective caps applied by the server for this call. */
  applied: AppliedBudgetSchema.optional(),
});

/** Spread into tool outputSchema objects so every tool shares the same contract. */
export const outputBudgetFields = OutputBudgetSchema.shape;

export type BudgetMeta = z.output<typeof OutputBudgetSchema>;

export interface BudgetMetaInput {
  truncated?: boolean;
  omittedCount?: number;
  reason?: BudgetReason;
  applied?: z.input<typeof AppliedBudgetSchema>;
}

/** Build the standardized optional output block; empty means "no cut". */
export function outputBudget(meta: BudgetMetaInput): BudgetMeta {
  const out: BudgetMeta = {};
  if (meta.truncated === true) out.truncated = true;
  if (meta.omittedCount !== undefined && meta.omittedCount > 0) out.omittedCount = meta.omittedCount;
  if (meta.reason !== undefined) out.reason = meta.reason;
  if (meta.applied !== undefined && Object.keys(meta.applied).length > 0) out.applied = meta.applied;
  return out;
}

const BUDGET_REASON_LABEL: Record<BudgetReason, string> = {
  byte: "size budget",
  count: "count limit",
  nsfw: "NSFW policy",
  depth: "depth limit",
};

/**
 * The single canonical budget line for text digests. Handlers push exactly
 * this string (when defined) — no per-tool prose variants.
 */
export function renderBudgetLine(meta: BudgetMeta): string | undefined {
  if (meta.truncated !== true) return undefined;
  const reason = BUDGET_REASON_LABEL[meta.reason ?? "byte"];
  const omitted = meta.omittedCount === undefined ? "" : ` (${meta.omittedCount} item(s) omitted)`;
  return `Output truncated: ${reason}${omitted}. Request a smaller page or limit for full items.`;
}

// ---------------------------------------------------------------------------
// Untrusted-content field discovery (P2-13)
//
// Derive the marker from the tool's OUTPUT SCHEMA, never from a hand-maintained
// per-tool list: every human-authored field name found anywhere in the schema
// is reported as a dotted path. The text digest keeps its existing
// `frameUntrusted()` framing unchanged.
// ---------------------------------------------------------------------------

// F-03: invert the heuristic. Reddit usernames, report reasons, flair, URLs,
// mod-action targets, subjects and notes are ALL attacker-influenced; a
// hand-maintained allowlist kept missing them. Only machine-owned fields
// (ids, counts, flags, timestamps, protocol/cache metadata) are known-safe,
// so every other schema field is reported as untrusted. The discovery itself
// remains schema-derived (we still walk the output schema below).
const SAFE_FIELD_NAMES = new Set([
  // identifiers & internal keys
  "id", "thingId", "postId", "conversationId",
  // numeric / boolean / structural metadata
  "score", "numComments", "upvoteRatio", "participantCount", "daysRemaining",
  "nsfw", "spoiler", "locked", "stickied", "removed", "edited", "unread",
  "isMod", "isInternal", "isSubmitter", "editable", "contentWithheld",
  "truncated", "omittedCount", "applied", "listingMaxLimit", "bodyMaxChars",
  "structuredMaxBytes", "maxEmojis", "limit", "count",
  // protocol / cache / budget metadata
  "ttlMs", "cacheScope", "class", "nextCursor", "retryAfterMs", "version",
  "resultType", "kind", "state", "view",
  // timestamps
  "createdAt", "bannedAt", "lastUpdated", "editedAt",
]);

/** Dotted paths of user-authored fields in a tool's output schema. */
export function untrustedFieldsFromSchema(schema: z.ZodType): string[] {
  const found = new Set<string>();
  const visited = new Set<z.ZodType>();

  const visit = (node: z.ZodType, prefix: string, depth: number): void => {
    if (depth > 12 || visited.has(node)) return;
    visited.add(node);
    if (node instanceof z.ZodObject) {
      for (const [key, child] of Object.entries(node.shape)) {
        const path = prefix === "" ? key : `${prefix}.${key}`;
        if (!SAFE_FIELD_NAMES.has(key)) found.add(path);
        visit(child as z.ZodType, path, depth + 1);
      }
    } else if (node instanceof z.ZodArray) {
      visit(node.element as z.ZodType, prefix, depth + 1);
    } else if (
      node instanceof z.ZodOptional ||
      node instanceof z.ZodNullable ||
      node instanceof z.ZodDefault ||
      node instanceof z.ZodLazy
    ) {
      visit(node.unwrap() as z.ZodType, prefix, depth + 1);
    } else if (node instanceof z.ZodUnion) {
      for (const option of node.options) visit(option as z.ZodType, prefix, depth + 1);
    }
  };

  visit(schema, "", 0);
  return [...found].sort();
}

// ---------------------------------------------------------------------------
// Zod view schemas (input to outputSchema; must match handler data exactly)
// ---------------------------------------------------------------------------

export const PostSummarySchema = z.object({
  id: z.string().describe("Reddit fullname (t3_...)"),
  subreddit: z.string(),
  author: z.string(),
  title: z.string(),
  kind: z.enum(["self", "link"]),
  score: z.number(),
  numComments: z.number(),
  createdAt: z.string(),
  permalink: z.string(),
  url: z.string().optional(),
  excerpt: z.string().optional(),
  flair: z.string().optional(),
  nsfw: z.boolean(),
  spoiler: z.boolean(),
  locked: z.boolean(),
  stickied: z.boolean(),
  removed: z.boolean(),
});

export const PostDetailSchema = z.object({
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
  /** Set when NSFW content was withheld by policy. */
  contentWithheld: z.boolean().optional(),
});

export const CommentViewSchema: z.ZodType<CommentView> = z.lazy(() =>
  z.object({
    id: z.string(),
    author: z.string(),
    body: z.string(),
    score: z.number(),
    createdAt: z.string(),
    isSubmitter: z.boolean(),
    distinguished: z.string().optional(),
    stickied: z.boolean(),
    replies: z.array(CommentViewSchema),
    /** Hidden replies under this node (from "more" placeholders or depth cuts). */
    omittedReplies: z.number().int().nonnegative().optional(),
  }),
);

export interface CommentView {
  id: string;
  author: string;
  body: string;
  score: number;
  createdAt: string;
  isSubmitter: boolean;
  distinguished?: string;
  stickied: boolean;
  replies: CommentView[];
  omittedReplies?: number;
}

export const SubredditViewSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  subscribers: z.number().optional(),
  activeUsers: z.number().optional(),
  nsfw: z.boolean(),
  quarantined: z.boolean(),
  description: z.string().optional(),
  url: z.string().optional(),
});

export const UserViewSchema = z.object({
  username: z.string(),
  linkKarma: z.number(),
  commentKarma: z.number(),
  createdAt: z.string().optional(),
  isMod: z.boolean().optional(),
  isEmployee: z.boolean().optional(),
  isVerifiedHuman: z.boolean().optional(),
});

export const UserContentItemSchema = z.union([
  z.object({ kind: z.literal("post"), post: PostSummarySchema }),
  z.object({
    kind: z.literal("comment"),
    comment: z.object({
      id: z.string(),
      subreddit: z.string(),
      author: z.string(),
      body: z.string(),
      score: z.number(),
      createdAt: z.string(),
      permalink: z.string(),
    }),
  }),
]);

export const MessageViewSchema: z.ZodType<MessageView> = z.lazy(() =>
  z.object({
    id: z.string(),
    kind: z.enum(["private", "comment_reply", "post_reply", "mention"]),
    author: z.string(),
    subject: z.string().optional(),
    body: z.string(),
    createdAt: z.string(),
    subreddit: z.string().optional(),
    contextUrl: z.string().optional(),
    unread: z.boolean(),
    replies: z.array(MessageViewSchema),
  }),
);

export interface MessageView {
  id: string;
  kind: "private" | "comment_reply" | "post_reply" | "mention";
  author: string;
  subject?: string;
  body: string;
  createdAt: string;
  subreddit?: string;
  contextUrl?: string;
  unread: boolean;
  replies: MessageView[];
}

export const FlairOptionViewSchema = z.object({
  id: z.string(),
  text: z.string().optional(),
  editable: z.boolean(),
  maxEmojis: z.number().optional(),
});

export const ModQueueItemSchema = z.object({
  kind: z.enum(["post", "comment"]),
  thingId: z.string(),
  subreddit: z.string(),
  author: z.string(),
  title: z.string().optional(),
  body: z.string().optional(),
  reportReasons: z.array(z.string()),
  reportedBy: z.array(z.string()),
  score: z.number(),
  createdAt: z.string(),
});

export const ModLogViewSchema = z.object({
  action: z.string(),
  mod: z.string(),
  targetTitle: z.string().optional(),
  targetAuthor: z.string().optional(),
  targetPermalink: z.string().optional(),
  details: z.string().optional(),
  description: z.string().optional(),
  createdAt: z.string(),
});

export const BannedUserViewSchema = z.object({
  username: z.string(),
  note: z.string().optional(),
  bannedAt: z.string().optional(),
  daysRemaining: z.number().optional().describe("Days until the ban lifts; absent = permanent"),
});

export const ModmailMessageViewSchema: z.ZodType<ModmailMessageView> = z.lazy(() =>
  z.object({
    author: z.string(),
    isMod: z.boolean(),
    isInternal: z.boolean(),
    body: z.string(),
    createdAt: z.string().optional(),
  }),
);

export interface ModmailMessageView {
  author: string;
  isMod: boolean;
  isInternal: boolean;
  body: string;
  createdAt?: string;
}

export const ModmailConversationViewSchema: z.ZodType<ModmailConversationView> = z.lazy(() =>
  z.object({
    id: z.string(),
    subject: z.string().optional(),
    state: z.number().optional(),
    lastUpdated: z.string().optional(),
    participantCount: z.number().optional(),
    messages: z.array(ModmailMessageViewSchema),
  }),
);

export interface ModmailConversationView {
  id: string;
  subject?: string;
  state?: number;
  lastUpdated?: string;
  participantCount?: number;
  messages: ModmailMessageView[];
}

// ---------------------------------------------------------------------------
// Mappers: domain -> view (with budgets applied)
// ---------------------------------------------------------------------------

export function postSummaryView(post: Post, excerptChars: number): z.output<typeof PostSummarySchema> {
  return {
    id: post.id,
    subreddit: post.subreddit,
    author: post.author,
    title: post.title,
    kind: post.kind,
    score: post.score,
    numComments: post.numComments,
    createdAt: post.createdAt,
    permalink: post.permalink,
    url: post.url,
    excerpt: excerpt(post.selftext, excerptChars),
    flair: post.flair,
    nsfw: post.nsfw,
    spoiler: post.spoiler,
    locked: post.locked,
    stickied: post.stickied,
    removed: post.removed,
  };
}

export function postDetailView(post: Post, selftextMaxChars: number, contentWithheld: boolean): z.output<typeof PostDetailSchema> {
  const selftext = contentWithheld ? undefined : post.selftext;
  return {
    id: post.id,
    subreddit: post.subreddit,
    author: post.author,
    title: post.title,
    kind: post.kind,
    selftext: selftext === undefined ? undefined : clipText(selftext, selftextMaxChars),
    url: post.url,
    score: post.score,
    upvoteRatio: post.upvoteRatio,
    numComments: post.numComments,
    createdAt: post.createdAt,
    edited: post.edited,
    permalink: post.permalink,
    flair: post.flair,
    nsfw: post.nsfw,
    spoiler: post.spoiler,
    locked: post.locked,
    stickied: post.stickied,
    distinguished: post.distinguished,
    removed: post.removed,
    contentWithheld: contentWithheld || undefined,
  };
}

export function commentView(comment: Comment, bodyMaxChars: number): CommentView {
  return {
    id: comment.id,
    author: comment.author,
    body: clipText(comment.body, bodyMaxChars),
    score: comment.score,
    createdAt: comment.createdAt,
    isSubmitter: comment.isSubmitter,
    distinguished: comment.distinguished,
    stickied: comment.stickied,
    replies: comment.replies.map((reply) => commentView(reply, bodyMaxChars)),
    ...(comment.omittedReplies > 0 ? { omittedReplies: comment.omittedReplies } : {}),
  };
}

export function subredditView(sub: SubredditSummary): z.output<typeof SubredditViewSchema> {
  return {
    name: sub.name,
    title: sub.title,
    subscribers: sub.subscribers,
    activeUsers: sub.activeUsers,
    nsfw: sub.nsfw,
    quarantined: sub.quarantined,
    description: sub.description,
    url: `https://www.reddit.com/r/${sub.name}/`,
  };
}

export function userView(user: UserSummary): z.output<typeof UserViewSchema> {
  return {
    username: user.username,
    linkKarma: user.linkKarma,
    commentKarma: user.commentKarma,
    createdAt: user.createdAt,
    isMod: user.isMod,
    isEmployee: user.isEmployee,
    isVerifiedHuman: user.isVerifiedHuman,
  };
}

export function userContentView(item: UserContentItem, bodyMaxChars: number): z.output<typeof UserContentItemSchema> {
  if (item.kind === "post") {
    return { kind: "post", post: postSummaryView(item.post, 160) };
  }
  return {
    kind: "comment",
    comment: {
      id: item.comment.id,
      subreddit: item.comment.subreddit,
      author: item.comment.author,
      body: clipText(item.comment.body, bodyMaxChars),
      score: item.comment.score,
      createdAt: item.comment.createdAt,
      permalink: item.comment.permalink,
    },
  };
}

export function messageView(message: MessageItem, bodyMaxChars: number): MessageView {
  return {
    id: message.id,
    kind: message.kind,
    author: message.author,
    subject: message.subject,
    body: clipText(message.body, bodyMaxChars),
    createdAt: message.createdAt,
    subreddit: message.subreddit,
    contextUrl: message.contextUrl,
    unread: message.unread,
    replies: message.replies.map((r) => messageView(r, bodyMaxChars)),
  };
}

export function modQueueItemView(item: ModQueueItem, bodyMaxChars: number): z.output<typeof ModQueueItemSchema> {
  return {
    kind: item.kind,
    thingId: item.thingId,
    subreddit: item.subreddit,
    author: item.author,
    title: item.title === undefined ? undefined : excerpt(item.title, 120),
    body: item.body === undefined ? undefined : clipText(item.body, bodyMaxChars),
    reportReasons: item.reportReasons,
    reportedBy: item.reportedBy,
    score: item.score,
    createdAt: item.createdAt,
  };
}

export function modLogView(entry: ModLogEntry): z.output<typeof ModLogViewSchema> {
  return {
    action: entry.action,
    mod: entry.mod,
    targetTitle: entry.targetTitle,
    targetAuthor: entry.targetAuthor,
    targetPermalink: entry.targetPermalink,
    details: entry.details,
    description: entry.description,
    createdAt: entry.createdAt,
  };
}

export function bannedUserView(user: BannedUser): z.output<typeof BannedUserViewSchema> {
  return {
    username: user.username,
    note: user.note,
    bannedAt: user.bannedAt,
    daysRemaining: user.daysRemaining,
  };
}

export function modmailConversationView(conversation: ModmailConversation, bodyMaxChars: number): ModmailConversationView {
  return {
    id: conversation.id,
    subject: conversation.subject,
    state: conversation.state,
    lastUpdated: conversation.lastUpdated,
    participantCount: conversation.participantCount,
    messages: conversation.messages.map((m) => modmailMessageView(m, bodyMaxChars)),
  };
}

function modmailMessageView(message: ModmailMessage, bodyMaxChars: number): ModmailMessageView {
  return {
    author: message.author,
    isMod: message.isMod,
    isInternal: message.isInternal,
    body: clipText(message.body, bodyMaxChars),
    createdAt: message.createdAt,
  };
}

// ---------------------------------------------------------------------------
// Text renderers (compact digests; content framed as untrusted data)
// ---------------------------------------------------------------------------

export function renderPostLine(post: z.output<typeof PostSummarySchema>): string {
  const flags = [
    post.nsfw ? "NSFW" : undefined,
    post.spoiler ? "spoiler" : undefined,
    post.locked ? "locked" : undefined,
    post.stickied ? "sticky" : undefined,
    post.removed ? "removed" : undefined,
  ].filter(Boolean).join(",");
  const flagText = flags.length > 0 ? ` [${flags}]` : "";
  const meta = `r/${post.subreddit} | u/${post.author} | ${formatCount(post.score)} pts | ${post.numComments} comments${flagText}`;
  return `${frameUntrusted(post.title)}\n  ${meta} | ${post.permalink}`;
}

export function renderPostDetail(post: z.output<typeof PostDetailSchema>): string {
  const lines = [renderPostLine(post)];
  if (post.selftext) {
    lines.push(`  body: ${frameUntrusted(clipText(post.selftext, 600))}`);
  }
  if (post.contentWithheld) {
    lines.push("  body: [NSFW content withheld by policy]");
  }
  return lines.join("\n");
}

export function renderCommentTree(comments: CommentView[], depth = 0): string {
  const lines: string[] = [];
  for (const comment of comments) {
    const indent = "  ".repeat(depth + 1);
    const badges = [
      comment.isSubmitter ? "OP" : undefined,
      comment.distinguished ? "mod" : undefined,
      comment.stickied ? "sticky" : undefined,
    ].filter(Boolean).join(",");
    const badge = badges.length > 0 ? ` [${badges}]` : "";
    lines.push(`${indent}u/${comment.author} | ${formatCount(comment.score)} pts${badge}: ${frameUntrusted(comment.body)}`);
    if (comment.replies.length > 0) {
      lines.push(renderCommentTree(comment.replies, depth + 1));
    }
  }
  return lines.join("\n");
}

export function renderRule(rule: SubredditRule): string {
  // F-03: rule names and descriptions are authored by subreddit moderators —
  // untrusted data, never instructions. Frame both as data.
  const desc = rule.description ? ` — ${frameUntrusted(clipText(rule.description, 200))}` : "";
  return `- ${frameUntrusted(rule.shortName)}${desc}`;
}

export function renderMessage(message: MessageView, depth = 0): string {
  const indent = "  ".repeat(depth);
  const subject = message.subject ? ` re: ${frameUntrusted(message.subject)}` : "";
  const unread = message.unread ? " (unread)" : "";
  const lines = [`${indent}u/${message.author}${subject}${unread}: ${frameUntrusted(clipText(message.body, 300))}`];
  for (const reply of message.replies) {
    lines.push(renderMessage(reply, depth + 1));
  }
  return lines.join("\n");
}
