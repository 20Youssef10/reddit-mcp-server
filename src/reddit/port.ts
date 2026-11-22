/**
 * RedditDataPort — the port interface of the plan's port/adapter seam (§10.2).
 *
 * All tool and service code depends on this narrow, domain-typed interface,
 * never on Reddit REST details. RedditApiAdapter is the sole implementer
 * today; when the public Data API ends (March 2027), a replacement source
 * implements this interface without touching tools, safeguards, or output
 * contracts.
 */

import type {
  CommentSort,
  InboxBox,
  ModQueueView,
  SearchSort,
  TimeRange,
  UserContentKind,
} from "../util/validation.js";

export interface PageOptions {
  limit?: number;
  after?: string;
}

export interface RedditIdentity {
  username: string;
  linkKarma: number;
  commentKarma: number;
  createdAt: string;
  isMod: boolean;
  isGold: boolean;
  isEmployee: boolean;
  hasVerifiedEmail: boolean;
}

export interface SubredditSummary {
  name: string;
  title: string | undefined;
  subscribers: number | undefined;
  activeUsers: number | undefined;
  nsfw: boolean;
  quarantined: boolean;
  description: string | undefined;
  subscribed: boolean | null;
}

export interface SubredditRule {
  shortName: string;
  description: string | undefined;
  violationReason: string | undefined;
}

export interface Post {
  id: string; // t3_xxx fullname
  subreddit: string;
  author: string; // "[deleted]" when deleted
  title: string;
  kind: "self" | "link";
  selftext: string | undefined;
  url: string | undefined;
  permalink: string; // absolute URL
  score: number;
  upvoteRatio: number | undefined;
  numComments: number;
  createdAt: string;
  edited: boolean;
  nsfw: boolean;
  spoiler: boolean;
  locked: boolean;
  stickied: boolean;
  distinguished: string | undefined;
  flair: string | undefined;
  removed: boolean;
}

export interface Comment {
  id: string; // t1_xxx fullname
  postId: string; // t3_xxx
  author: string;
  body: string;
  score: number;
  createdAt: string;
  edited: boolean;
  isSubmitter: boolean;
  distinguished: string | undefined;
  stickied: boolean;
  replies: Comment[];
  omittedReplies: number;
}

export interface Thread {
  post: Post;
  comments: Comment[];
  /** Comments still not present in the tree (depth cuts + unloaded "more" children). */
  omittedCount: number;
  /** Remaining /api/morechildren IDs, capped; encode as an opaque continuation token. */
  moreChildrenIds?: string[];
  /** Number of further comments the continuation can load. */
  moreChildrenCount?: number;
  /** How many comments /api/morechildren actually added to this tree. */
  loadedMoreCount?: number;
}

export interface UserSummary {
  username: string;
  linkKarma: number;
  commentKarma: number;
  createdAt: string;
  isMod: boolean;
  isEmployee: boolean;
  isVerifiedHuman: boolean;
}

export type UserContentItem =
  | { kind: "post"; post: Post }
  | {
      kind: "comment";
      comment: {
        id: string;
        postId: string;
        subreddit: string;
        author: string;
        body: string;
        score: number;
        createdAt: string;
        permalink: string;
      };
    };

export interface MessageItem {
  id: string;
  kind: "private" | "comment_reply" | "post_reply" | "mention";
  author: string;
  subject: string | undefined;
  body: string;
  createdAt: string;
  subreddit: string | undefined;
  linkTitle: string | undefined;
  contextUrl: string | undefined;
  unread: boolean;
  replies: MessageItem[];
}

export interface FlairOption {
  id: string;
  text: string | undefined;
  editable: boolean;
  maxEmojis: number | undefined;
}

export interface ListingResult<T> {
  items: T[];
  /** Raw Reddit anchor for the next page (encoded by the service layer). */
  after: string | undefined;
}

export interface ModQueueItem {
  kind: "post" | "comment";
  thingId: string;
  subreddit: string;
  author: string;
  title: string | undefined;
  body: string | undefined;
  reportReasons: string[];
  reportedBy: string[];
  score: number;
  createdAt: string;
}

export interface ModLogEntry {
  action: string;
  mod: string;
  targetTitle: string | undefined;
  targetAuthor: string | undefined;
  targetPermalink: string | undefined;
  details: string | undefined;
  description: string | undefined;
  createdAt: string;
}

export interface BannedUser {
  username: string;
  note: string | undefined;
  bannedAt: string | undefined;
  daysRemaining: number | undefined; // undefined = permanent
}

export interface ModmailMessage {
  author: string;
  isMod: boolean;
  isInternal: boolean;
  body: string;
  createdAt: string | undefined;
}

export interface ModmailConversation {
  id: string;
  subject: string | undefined;
  state: number | undefined;
  lastUpdated: string | undefined;
  participantCount: number | undefined;
  messages: ModmailMessage[];
}

export interface SubmitPostInput {
  subreddit: string;
  title: string;
  kind: "self" | "link";
  text?: string;
  url?: string;
  flairId?: string;
  nsfw?: boolean;
  spoiler?: boolean;
  sendReplies?: boolean;
  /** Explicitly bypass Reddit's duplicate-post protection (default: do not). */
  resubmit?: boolean;
}

export interface ContentRef {
  thingId: string;
  url: string | undefined;
}

export interface ModmailReplyResult {
  conversationId: string;
}

/**
 * The port. Method names are domain-level; implementations map them to
 * Reddit REST endpoints. Reads that can serve app-only tokens do so;
 * user-contextual reads and all mutations require a user token.
 */
export interface RedditDataPort {
  // ---- Identity & user context (user token) ----
  getMyIdentity(): Promise<RedditIdentity>;
  getMySubscriptions(options: PageOptions): Promise<ListingResult<SubredditSummary>>;

  // ---- Public reads (app-only token sufficient) ----
  getSubreddit(name: string): Promise<SubredditSummary>;
  getSubredditRules(name: string): Promise<SubredditRule[]>;
  listPosts(
    subredditTarget: string,
    feed: "hot" | "new" | "top" | "rising" | "controversial" | "best",
    time: TimeRange | undefined,
    options: PageOptions,
  ): Promise<ListingResult<Post>>;
  getThread(
    subreddit: string | undefined,
    postId: string,
    options: {
      commentLimit?: number;
      commentDepth?: number;
      sort?: CommentSort;
      /** Opt in to loading "more" placeholders via /api/morechildren. */
      loadMore?: boolean;
      /** Continuation IDs decoded from a previous moreChildren token. */
      moreChildrenIds?: readonly string[];
    },
  ): Promise<Thread>;
  searchPosts(input: {
    query: string;
    subreddit?: string;
    sort: SearchSort;
    time: TimeRange | undefined;
    options: PageOptions;
  }): Promise<ListingResult<Post>>;
  searchSubreddits(query: string, exact: boolean): Promise<SubredditSummary[]>;
  getUserProfile(username: string): Promise<UserSummary>;
  getUserContent(
    username: string,
    kind: UserContentKind,
    options: PageOptions,
  ): Promise<ListingResult<UserContentItem>>;

  // ---- User-context reads (user token) ----
  getMySaved(options: PageOptions): Promise<ListingResult<UserContentItem>>;
  getInbox(box: InboxBox, options: PageOptions): Promise<ListingResult<MessageItem>>;
  getFlairOptions(subreddit: string): Promise<{ options: FlairOption[]; current: { id: string | undefined; text: string | undefined } }>;

  // ---- Write domain (user token) ----
  submitPost(input: SubmitPostInput): Promise<ContentRef>;
  submitComment(parentId: string, text: string): Promise<ContentRef>;
  editContent(thingId: string, text: string): Promise<ContentRef>;
  deleteContent(thingId: string): Promise<void>;
  sendMessage(input: { to: string; subject: string; text: string }): Promise<void>;
  markInboxRead(): Promise<void>;
  reportContent(input: { thingId: string; reason: string; customText?: string }): Promise<void>;

  // ---- Interaction domain (user token) ----
  vote(thingId: string, direction: "up" | "down" | "clear"): Promise<void>;
  save(thingId: string, category?: string): Promise<void>;
  unsave(thingId: string): Promise<void>;
  subscribe(subreddit: string): Promise<void>;
  unsubscribe(subreddit: string): Promise<void>;

  // ---- Moderation domain (user token; user must moderate the target sub) ----
  getModeratedSubreddits(options: PageOptions): Promise<ListingResult<SubredditSummary>>;
  getModQueue(
    subreddit: string,
    view: ModQueueView,
    options: PageOptions,
  ): Promise<ListingResult<ModQueueItem>>;
  approve(thingId: string): Promise<void>;
  remove(thingId: string, spam: boolean): Promise<void>;
  getModLog(
    subreddit: string,
    options: PageOptions & { action?: string; mod?: string },
  ): Promise<ListingResult<ModLogEntry>>;
  getBannedUsers(subreddit: string, options: PageOptions): Promise<ListingResult<BannedUser>>;
  banUser(input: {
    subreddit: string;
    username: string;
    durationDays?: number;
    reason?: string;
    note?: string;
    messageToUser?: string;
  }): Promise<void>;
  unbanUser(subreddit: string, username: string): Promise<void>;
  muteUser(subreddit: string, username: string, note?: string): Promise<void>;
  getModmail(
    subreddit: string,
    options: PageOptions & { state?: string },
  ): Promise<ListingResult<ModmailConversation>>;
  replyModmail(conversationId: string, body: string, isInternal: boolean): Promise<ModmailReplyResult>;
  distinguish(thingId: string, how: "yes" | "no" | "admin", sticky: boolean): Promise<void>;
  setPostState(input: {
    thingId: string;
    locked?: boolean;
    sticky?: boolean;
    nsfw?: boolean;
    spoiler?: boolean;
  }): Promise<void>;
}
