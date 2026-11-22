/**
 * Pure mappers: Reddit wire format -> domain types (plan §10.2).
 * Split from adapter.ts to respect the <=800 LOC module gate (§12.1).
 */

import type {
  BannedUser,
  Comment,
  MessageItem,
  ModLogEntry,
  ModmailMessage,
  ModQueueItem,
  Post,
  SubredditSummary,
} from "./port.js";
import type {
  RedditBannedUserData,
  RedditCommentData,
  RedditListing,
  RedditMessageData,
  RedditModActionData,
  RedditModmailConversationsResponse,
  RedditPostData,
  RedditSubredditData,
} from "./types.js";

export const PERMALINK_BASE = "https://www.reddit.com";
const DELETED_AUTHOR = "[deleted]";
const REMOVED_BODY = "[removed]";
const DELETED_BODY = "[deleted]";


export function iso(unixSeconds: number | undefined | null): string {
  return new Date((unixSeconds ?? 0) * 1000).toISOString();
}

export function isoOpt(unixSeconds: number | undefined | null): string | undefined {
  if (unixSeconds === undefined || unixSeconds === null) return undefined;
  return new Date(unixSeconds * 1000).toISOString();
}

export function mapSubreddit(data: RedditSubredditData): SubredditSummary {
  return {
    name: data.display_name,
    title: data.title ?? undefined,
    subscribers: data.subscribers,
    activeUsers: data.active_user_count ?? data.accounts_active ?? undefined,
    nsfw: data.over18 ?? false,
    quarantined: data.quarantine ?? false,
    description: data.public_description?.trim() || undefined,
    subscribed: data.user_is_subscriber ?? null,
  };
}

export function mapPost(data: RedditPostData): Post {
  const author = data.author ?? DELETED_AUTHOR;
  const removed = Boolean(data.removed_by_category) || data.banned_by !== null;
  const selftext = data.selftext === REMOVED_BODY || data.selftext === DELETED_BODY
    ? data.selftext
    : data.selftext?.trim() || undefined;
  return {
    id: data.name,
    subreddit: data.subreddit,
    author,
    title: data.title,
    kind: data.is_self === false || data.url_overridden_by_dest ? "link" : "self",
    selftext,
    url: data.url_overridden_by_dest ?? undefined,
    permalink: `${PERMALINK_BASE}${data.permalink}`,
    score: data.score ?? 0,
    upvoteRatio: data.upvote_ratio,
    numComments: data.num_comments ?? 0,
    createdAt: iso(data.created_utc),
    edited: data.edited !== false && data.edited !== undefined,
    nsfw: data.over_18 ?? false,
    spoiler: data.spoiler ?? false,
    locked: data.locked ?? false,
    stickied: data.stickied ?? false,
    distinguished: data.distinguished ?? undefined,
    flair: data.link_flair_text ?? undefined,
    removed,
  };
}

export function flattenComments(
  children: Array<{ kind: string; data: RedditCommentData }>,
  postId: string,
  depth: number,
  maxDepth: number,
): { comments: Comment[]; omitted: number } {
  const comments: Comment[] = [];
  let omitted = 0;
  for (const child of children) {
    const data = child.data;
    let replies: Comment[] = [];
    if (maxDepth > depth + 1 && data.replies && typeof data.replies === "object") {
      const nested = (data.replies as RedditListing<RedditCommentData>).data?.children ?? [];
      const result = flattenComments(
        nested.filter((c) => c.kind === "t1"),
        postId,
        depth + 1,
        maxDepth,
      );
      replies = result.comments;
      omitted += result.omitted;
    } else if (data.replies && typeof data.replies === "object") {
      const nested = (data.replies as RedditListing<RedditCommentData>).data?.children ?? [];
      omitted += countCommentChildren(nested);
    }
    comments.push({
      id: data.name,
      postId,
      author: data.author ?? DELETED_AUTHOR,
      body: data.body ?? REMOVED_BODY,
      score: data.score ?? 0,
      createdAt: iso(data.created_utc),
      edited: data.edited !== false && data.edited !== undefined,
      isSubmitter: data.is_submitter ?? false,
      distinguished: data.distinguished ?? undefined,
      stickied: data.stickied ?? false,
      replies,
      omittedReplies: 0,
    });
  }
  return { comments, omitted };
}

export function countCommentChildren(children: Array<{ kind: string; data: RedditCommentData }>): number {
  let count = 0;
  for (const child of children) {
    if (child.kind !== "t1") continue;
    count += 1;
    if (child.data.replies && typeof child.data.replies === "object") {
      count += countCommentChildren((child.data.replies as RedditListing<RedditCommentData>).data?.children ?? []);
    }
  }
  return count;
}

export function mapStandaloneComment(data: RedditCommentData): {
  id: string;
  postId: string;
  subreddit: string;
  author: string;
  body: string;
  score: number;
  createdAt: string;
  permalink: string;
} {
  return {
    id: data.name,
    postId: data.link_id,
    subreddit: data.subreddit,
    author: data.author ?? DELETED_AUTHOR,
    body: data.body ?? REMOVED_BODY,
    score: data.score ?? 0,
    createdAt: iso(data.created_utc),
    permalink: `${PERMALINK_BASE}${data.permalink}`,
  };
}

export function mapMessage(data: RedditMessageData): MessageItem {
  const kind: MessageItem["kind"] = data.was_comment
    ? data.type === "t1"
      ? /t1/.test(data.parent_id ?? "")
        ? "comment_reply"
        : "post_reply"
      : "mention"
    : "private";
  const replies: MessageItem[] =
    data.replies && typeof data.replies === "object"
      ? (data.replies as RedditListing<RedditMessageData>).data?.children?.map((c) => mapMessage(c.data)) ?? []
      : [];
  return {
    id: data.name,
    kind,
    author: data.author ?? DELETED_AUTHOR,
    subject: data.subject ?? data.link_title ?? undefined,
    body: data.body ?? "",
    createdAt: iso(data.created_utc),
    subreddit: data.subreddit ?? undefined,
    linkTitle: data.link_title ?? undefined,
    contextUrl: data.context ? `${PERMALINK_BASE}${data.context}` : undefined,
    unread: data.new ?? false,
    replies,
  };
}

export function mapQueueItem(kind: string, data: RedditCommentData | RedditPostData): ModQueueItem {
  const isPost = kind === "t3";
  const post = data as RedditPostData;
  const comment = data as RedditCommentData;
  const reportReasons = extractReportReasons(data);
  return {
    kind: isPost ? "post" : "comment",
    thingId: (post.name ?? comment.name) as string,
    subreddit: (post.subreddit ?? comment.subreddit) as string,
    author: (post.author ?? comment.author) ?? DELETED_AUTHOR,
    title: isPost ? post.title : undefined,
    body: isPost ? post.selftext ?? undefined : comment.body ?? undefined,
    reportReasons,
    reportedBy: extractReportedBy(data),
    score: (post.score ?? comment.score ?? 0) as number,
    createdAt: iso((post.created_utc ?? comment.created_utc) as number),
  };
}

export function extractReportReasons(data: RedditCommentData | RedditPostData): string[] {
  const record = data as unknown as Record<string, unknown>;
  const reasons: string[] = [];
  // user_reports: [[text, count, ...], ...]; mod_reports: [[text, mod], ...]
  const userReports = record.user_reports as Array<[string, number] | undefined> | undefined;
  if (Array.isArray(userReports)) {
    for (const report of userReports) {
      if (Array.isArray(report) && typeof report[0] === "string" && report[0].length > 0) reasons.push(report[0]);
    }
  }
  const modReports = record.mod_reports as Array<[string, string] | undefined> | undefined;
  if (Array.isArray(modReports)) {
    for (const report of modReports) {
      if (Array.isArray(report) && typeof report[0] === "string" && report[0].length > 0) reasons.push(`${report[0]} (mod)`);
    }
  }
  return reasons;
}

export function extractReportedBy(data: RedditCommentData | RedditPostData): string[] {
  const record = data as unknown as Record<string, unknown>;
  const by = record.user_reports_by as string[] | undefined;
  return Array.isArray(by) ? by.filter((x) => typeof x === "string") : [];
}

export function mapModmailConversationMessage(m: NonNullable<RedditModmailConversationsResponse["messages"]>[string]): ModmailMessage {
  return {
    author: m.author?.name ?? "[unknown]",
    isMod: m.author?.isMod ?? false,
    isInternal: m.isInternal ?? false,
    body: m.body ?? "",
    createdAt: isoOpt(m.date),
  };
}

export function mapModLog(data: RedditModActionData): ModLogEntry {
  return {
    action: data.action,
    mod: data.mod ?? "[unknown]",
    targetTitle: data.target_title ?? undefined,
    targetAuthor: data.target_author ?? undefined,
    targetPermalink: data.target_permalink ? `${PERMALINK_BASE}${data.target_permalink}` : undefined,
    details: data.details ?? undefined,
    description: data.description ?? undefined,
    createdAt: iso(data.created_utc),
  };
}

export function mapBannedUser(data: RedditBannedUserData): BannedUser {
  return {
    username: data.name,
    note: data.note ?? undefined,
    bannedAt: isoOpt(data.date),
    daysRemaining: data.how_long ?? undefined,
  };
}

/** Convert a subreddit target (name / a+b / u/name/m/multi) into a listing path segment. */
export function listingPathForTarget(target: string, feed: string): string {
  if (/^u\/[A-Za-z0-9_-]{3,20}\/m\/[A-Za-z0-9_]{1,50}$/i.test(target)) {
    // User multireddit: /user/{name}/m/{multi}/{feed}
    return `/${target.replace(/^u\//i, "user/")}/${feed}`;
  }
  return `/r/${target}/${feed}`;
}
