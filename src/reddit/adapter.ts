/**
 * RedditApiAdapter — the sole implementation of RedditDataPort (plan §10.2).
 * Maps domain operations to Reddit Data API REST endpoints. All endpoint
 * knowledge lives here (and nowhere else) so the data source stays swappable
 * after the public Data API sunset (March 2027).
 */

import type {
  BannedUser,
  Comment,
  ContentRef,
  FlairOption,
  ListingResult,
  MessageItem,
  ModLogEntry,
  ModQueueItem,
  ModmailConversation,
  ModmailMessage,
  ModmailReplyResult,
  PageOptions,
  Post,
  RedditDataPort,
  RedditIdentity,
  SubredditRule,
  SubredditSummary,
  SubmitPostInput,
  Thread,
  UserContentItem,
  UserSummary,
} from "./port.js";
import type {
  RedditBannedUserData,
  RedditCommentData,
  RedditFlairSelectorResponse,
  RedditListing,
  RedditMessageData,
  RedditMoreChildrenResponse,
  RedditMoreData,
  RedditModActionData,
  RedditModmailConversationResponse,
  RedditModmailConversationsResponse,
  RedditPostData,
  RedditRulesResponse,
  RedditSubredditData,
  RedditUserData,
  RtJson,
} from "./types.js";
import { RedditError } from "./errors.js";
import { getScope } from "../util/request-context.js";
import type { RequestScope } from "../util/request-context.js";
import { assertRtJsonOk } from "./rest-client.js";
import type { RestClient } from "./rest-client.js";
import {
  PERMALINK_BASE,
  flattenComments,
  iso,
  isoOpt,
  listingPathForTarget,
  mapBannedUser,
  mapMessage,
  mapModLog,
  mapModmailConversationMessage,
  mapPost,
  mapQueueItem,
  mapStandaloneComment,
  mapSubreddit,
} from "./mappers.js";

/**
 * Per-call OAuth context (F-04). The registry publishes it through
 * AsyncLocalStorage (`runWithScope`); the adapter reads it via `getScope()`.
 * Re-exported for callers that constructed the adapter with an explicit
 * fallback scope (direct adapter use in tests).
 */
export type { RequestScope } from "../util/request-context.js";

/**
 * Adapter-owned endpoint -> OAuth scope map. Only endpoints where a 403 can
 * plausibly mean "missing scope" are listed; a 403 on any other endpoint (for
 * example a private subreddit's /about) stays ACCESS_DENIED. The first matching
 * fragment wins, so order from most specific to least.
 */
const SCOPE_BY_ENDPOINT: ReadonlyArray<readonly [string, string]> = [
  ["/api/mod/conversations", "modmail"],
  ["/api/set_subreddit_sticky", "modposts"],
  ["/api/read_all_messages", "privatemessages"],
  ["/api/editusertext", "edit"],
  ["/api/unfriend", "modcontributors"],
  ["/api/distinguish", "modposts"],
  ["/api/marknsfw", "modconfig"],
  ["/api/unmarknsfw", "modconfig"],
  ["/api/spoiler", "modconfig"],
  ["/api/unspoiler", "modconfig"],
  ["/api/subscribe", "subscribe"],
  ["/api/submit", "submit"],
  ["/api/comment", "submit"],
  ["/api/compose", "privatemessages"],
  ["/api/unsave", "save"],
  ["/api/approve", "modposts"],
  ["/api/remove", "modposts"],
  ["/api/unlock", "modposts"],
  ["/api/report", "report"],
  ["/api/vote", "vote"],
  ["/api/save", "save"],
  ["/api/friend", "modcontributors"],
  ["/api/lock", "modposts"],
  ["/api/del", "edit"],
  ["/api/v1/me", "identity"],
  ["/subreddits/mine/moderator", "modself"],
  ["/subreddits/mine/subscriber", "mysubreddits"],
  ["/about/log", "modlog"],
  ["/about/banned", "modcontributors"],
  ["/message/", "privatemessages"],
  ["/saved", "history"],
];

// --- Deep comment loading bounds (C2) ---------------------------------------
// A single call issues at most MAX_MORE_BATCHES POSTs of at most
// MAX_MORE_PER_BATCH IDs each. Loaded children are never re-scanned for new
// "more" placeholders, so there is no recursion loop. Whatever remains is
// surfaced as an opaque continuation token instead of being fetched eagerly.
const MAX_MORE_BATCHES = 3;
const MAX_MORE_PER_BATCH = 20;
const MAX_MORE_TOTAL = MAX_MORE_BATCHES * MAX_MORE_PER_BATCH; // 60
const MAX_AVAILABLE_MORE_IDS = 200; // matches pagination.ts token bound

interface MorePlaceholder {
  parentId: string;
  ids: string[];
  count: number;
}

interface LocatedComment {
  node: Comment;
  depth: number;
}

/** Walk a wire comment listing and collect every "more" placeholder. */
function collectMorePlaceholders(
  children: Array<{ kind: string; data: unknown }>,
  out: MorePlaceholder[],
): void {
  for (const child of children) {
    if (child.kind === "more") {
      const data = child.data as Partial<RedditMoreData> | undefined;
      const ids = Array.isArray(data?.children)
        ? data.children.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];
      if (ids.length > 0) {
        out.push({
          parentId: data?.parent_id ?? "",
          ids,
          count: typeof data?.count === "number" && data.count > 0 ? data.count : ids.length,
        });
      }
      continue;
    }
    if (child.kind === "t1") {
      const data = child.data as RedditCommentData | undefined;
      if (data?.replies && typeof data.replies === "object") {
        collectMorePlaceholders(
          (data.replies as RedditListing<RedditCommentData>).data?.children ?? [],
          out,
        );
      }
    }
  }
}

function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function locateComments(comments: readonly Comment[], depth: number, out: Map<string, LocatedComment>): void {
  for (const node of comments) {
    if (!out.has(node.id)) out.set(node.id, { node, depth });
    locateComments(node.replies, depth + 1, out);
  }
}

/** Map one /api/morechildren thing to a domain Comment (no nested "more" work). */
function mapLoadedComment(data: RedditCommentData, postId: string): Comment {
  return {
    id: data.name,
    postId,
    author: data.author ?? "[deleted]",
    body: data.body ?? "[removed]",
    score: data.score ?? 0,
    createdAt: iso(data.created_utc),
    edited: data.edited !== false && data.edited !== undefined,
    isSubmitter: data.is_submitter ?? false,
    distinguished: data.distinguished ?? undefined,
    stickied: data.stickied ?? false,
    replies: [],
    omittedReplies: 0,
  };
}

export class RedditApiAdapter implements RedditDataPort {
  private readonly rest: RestClient;
  private readonly requestScope: RequestScope;

  constructor(rest: RestClient, requestScope: RequestScope = { requiredScopes: [] }) {
    this.rest = rest;
    this.requestScope = requestScope;
  }

  /** Scope/gate context attached to every REST request for 403 classification. */
  private denyContext(path: string) {
    // Prefer the request-scoped value (F-04); the constructor value is only a
    // fallback for direct adapter use outside a registry-dispatched tool call.
    const current = getScope() ?? this.requestScope;
    const required = current.requiredScopes;
    const mapped = SCOPE_BY_ENDPOINT.find(([fragment]) => path.includes(fragment))?.[1];
    // Only claim a scope when the endpoint is known to be scope-sensitive.
    // Fall back to the tool's first required scope when the endpoint's mapped
    // scope is not among them; otherwise leave the 403 ungated (ACCESS_DENIED).
    const scope = mapped === undefined ? undefined : required.includes(mapped) ? mapped : required[0];
    return {
      scopeOnDeny: scope,
      gate: current.gate,
      requiredScopes: required,
    };
  }

  private getJson<T>(input: Parameters<RestClient["getJson"]>[0]): Promise<T> {
    return this.rest.getJson<T>({ ...input, ...this.denyContext(input.path) });
  }

  private postForm<T>(input: Parameters<RestClient["postForm"]>[0]): Promise<T> {
    return this.rest.postForm<T>({ ...input, ...this.denyContext(input.path) });
  }

  // ---------------------------------------------------------------- identity

  async getMyIdentity(): Promise<RedditIdentity> {
    const data = await this.getJson<RedditUserData>({
      path: "/api/v1/me",
      auth: "user",
      cacheClass: "none",
    });
    return {
      username: data.name,
      linkKarma: data.link_karma ?? 0,
      commentKarma: data.comment_karma ?? 0,
      createdAt: iso(data.created_utc),
      isMod: data.is_mod ?? false,
      isGold: data.is_gold ?? false,
      isEmployee: data.is_employee ?? false,
      hasVerifiedEmail: data.has_verified_email ?? false,
    };
  }

  async getMySubscriptions(options: PageOptions): Promise<ListingResult<SubredditSummary>> {
    const listing = await this.getJson<RedditListing<RedditSubredditData>>({
      path: "/subreddits/mine/subscriber",
      auth: "user",
      cacheClass: "listing",
      query: { limit: options.limit, after: options.after },
    });
    return {
      items: listing.data.children.map((c) => mapSubreddit(c.data)),
      after: listing.data.after ?? undefined,
    };
  }

  // ------------------------------------------------------------- public reads

  async getSubreddit(name: string): Promise<SubredditSummary> {
    const listing = await this.getJson<RedditListing<RedditSubredditData>>({
      path: `/r/${name}/about`,
      auth: "app",
      cacheClass: "subredditInfo",
    });
    if (listing.kind !== "Listing" || listing.data.children.length === 0) {
      throw new RedditError({ code: "NOT_FOUND", message: `Subreddit r/${name} not found.` });
    }
    return mapSubreddit(listing.data.children[0]!.data);
  }

  async getSubredditRules(name: string): Promise<SubredditRule[]> {
    const payload = await this.getJson<RedditRulesResponse>({
      path: `/r/${name}/about/rules`,
      auth: "app",
      cacheClass: "rules",
    });
    return (payload.rules ?? []).map((rule) => ({
      shortName: rule.short_name,
      description: rule.description ?? undefined,
      violationReason: rule.violation_reason ?? undefined,
    }));
  }

  async listPosts(
    subredditTarget: string,
    feed: "hot" | "new" | "top" | "rising" | "controversial" | "best",
    time: string | undefined,
    options: PageOptions,
  ): Promise<ListingResult<Post>> {
    const path = listingPathForTarget(subredditTarget, feed);
    const listing = await this.getJson<RedditListing<RedditPostData>>({
      path,
      auth: "app",
      cacheClass: "listing",
      query: { limit: options.limit, after: options.after, t: time },
    });
    return {
      items: listing.data.children.map((c) => mapPost(c.data)),
      after: listing.data.after ?? undefined,
    };
  }

  async getThread(
    subreddit: string | undefined,
    postId: string,
    options: {
      commentLimit?: number;
      commentDepth?: number;
      sort?: string;
      loadMore?: boolean;
      moreChildrenIds?: readonly string[];
    },
  ): Promise<Thread> {
    const sub = subreddit ?? "all";
    const payload = await this.getJson<RedditListing<unknown>[]>({
      path: `/r/${sub}/comments/${postId}`,
      auth: "app",
      cacheClass: "postDetail",
      query: {
        limit: options.commentLimit,
        depth: options.commentDepth,
        sort: options.sort,
      },
    });
    if (!Array.isArray(payload) || payload.length < 2) {
      throw new RedditError({ code: "PROTOCOL", message: `Unexpected comments payload for post ${postId}.` });
    }
    const postListing = payload[0] as RedditListing<RedditPostData>;
    const postChild = postListing?.data?.children?.[0];
    if (!postChild) {
      throw new RedditError({ code: "NOT_FOUND", message: `Post ${postId} not found (it may be deleted or removed).` });
    }
    const commentListing = payload[1] as RedditListing<RedditCommentData>;
    const allChildren = (commentListing?.data?.children ?? []) as Array<{ kind: string; data: unknown }>;
    const maxDepth = options.commentDepth ?? 10;
    const { comments, omitted } = flattenComments(
      allChildren.filter((c) => c.kind === "t1") as Array<{ kind: string; data: RedditCommentData }>,
      postChild.data.name,
      0,
      maxDepth,
    );

    // --- "more" placeholders (C2) -------------------------------------------
    // Discovery happens on every call so the tool can surface an actionable
    // continuation hint; network work only happens when explicitly requested.
    const placeholders: MorePlaceholder[] = [];
    collectMorePlaceholders(allChildren, placeholders);
    const availableCount = placeholders.reduce((sum, placeholder) => sum + placeholder.count, 0);
    const availableIds = uniqueIds(placeholders.flatMap((placeholder) => placeholder.ids)).slice(
      0,
      MAX_AVAILABLE_MORE_IDS,
    );
    const requestedIds = uniqueIds([
      ...(options.moreChildrenIds ?? []),
      ...(options.loadMore === true ? availableIds : []),
    ]).slice(0, MAX_AVAILABLE_MORE_IDS);
    const toLoad = requestedIds.slice(0, MAX_MORE_TOTAL);
    const remainingIds =
      requestedIds.length > 0 ? requestedIds.slice(toLoad.length) : availableIds.slice(0, MAX_AVAILABLE_MORE_IDS);

    const loadedWire: RedditCommentData[] = [];
    const parentById = new Map<string, string>();
    // No recursion: at most MAX_MORE_BATCHES POSTs, and children returned here
    // are never scanned for further placeholders inside this call.
    for (let batch = 0; batch < MAX_MORE_BATCHES; batch += 1) {
      const slice = toLoad.slice(batch * MAX_MORE_PER_BATCH, (batch + 1) * MAX_MORE_PER_BATCH);
      if (slice.length === 0) break;
      // postForm routes through RestClient (rate limiter, retries, timeout).
      const response = await this.postForm<RedditMoreChildrenResponse>({
        path: "/api/morechildren",
        auth: "app",
        cacheClass: "none",
        form: {
          api_type: "json",
          link_id: postChild.data.name,
          children: slice.join(","),
          limit: slice.length,
        },
      });
      const errors = response?.json?.errors ?? [];
      if (errors.length > 0) {
        // Curated message only — never echo raw Reddit error bodies.
        throw new RedditError({
          code: "VALIDATION",
          message: `Reddit rejected the /api/morechildren request (${errors.length} field error(s)).`,
        });
      }
      for (const thing of response?.json?.data?.things ?? []) {
        if (thing.kind !== "t1" || !thing.data?.name) continue;
        loadedWire.push(thing.data);
        parentById.set(thing.data.name, thing.data.parent_id ?? postChild.data.name);
      }
    }

    const located = new Map<string, LocatedComment>();
    locateComments(comments, 0, located);
    const seen = new Set<string>();
    let attachedCount = 0;
    for (const data of loadedWire) {
      const child = mapLoadedComment(data, postChild.data.name);
      if (seen.has(child.id) || located.has(child.id)) continue;
      seen.add(child.id);
      const parentId = parentById.get(child.id) ?? postChild.data.name;
      const parent = located.get(parentId);
      if (parent !== undefined) {
        if (parent.depth + 1 < maxDepth) {
          parent.node.replies.push(child);
          located.set(child.id, { node: child, depth: parent.depth + 1 });
          attachedCount += 1;
        }
      } else if (parentId === postChild.data.name) {
        comments.push(child);
        located.set(child.id, { node: child, depth: 0 });
        attachedCount += 1;
      }
      // Unknown parent: consumed but not attached; still counted as omitted.
    }

    return {
      post: mapPost(postChild.data),
      comments,
      omittedCount: Math.max(0, omitted + availableCount - attachedCount),
      ...(remainingIds.length > 0
        ? { moreChildrenIds: remainingIds, moreChildrenCount: remainingIds.length }
        : {}),
      ...(attachedCount > 0 ? { loadedMoreCount: attachedCount } : {}),
    };
  }

  async searchPosts(input: {
    query: string;
    subreddit?: string;
    sort: string;
    time: string | undefined;
    options: PageOptions;
  }): Promise<ListingResult<Post>> {
    const path = input.subreddit ? `/r/${input.subreddit}/search` : "/search";
    const listing = await this.getJson<RedditListing<RedditPostData>>({
      path,
      auth: "app",
      cacheClass: "listing",
      query: {
        q: input.query,
        sort: input.sort,
        t: input.time,
        limit: input.options.limit,
        after: input.options.after,
        restrict_sr: input.subreddit ? true : undefined,
        type: "link",
      },
    });
    return {
      items: listing.data.children.map((c) => mapPost(c.data)),
      after: listing.data.after ?? undefined,
    };
  }

  async searchSubreddits(query: string, exact: boolean): Promise<SubredditSummary[]> {
    if (exact) {
      const payload = await this.getJson<{ names?: string[] }>({
        path: "/api/search_reddit_names",
        auth: "app",
        cacheClass: "none",
        query: { query, exact: true },
      });
      return (payload.names ?? []).map((name) => ({
        name,
        title: undefined,
        subscribers: undefined,
        activeUsers: undefined,
        nsfw: false,
        quarantined: false,
        description: undefined,
        subscribed: null,
      }));
    }
    const listing = await this.getJson<RedditListing<RedditSubredditData>>({
      path: "/subreddits/search",
      auth: "app",
      cacheClass: "listing",
      query: { q: query, limit: 25 },
    });
    return listing.data.children.map((c) => mapSubreddit(c.data));
  }

  async getUserProfile(username: string): Promise<UserSummary> {
    const listing = await this.getJson<RedditListing<RedditUserData>>({
      path: `/user/${username}/about`,
      auth: "app",
      cacheClass: "user",
    });
    const child = listing?.data?.children?.[0]?.data;
    if (!child) {
      throw new RedditError({ code: "NOT_FOUND", message: `User u/${username} not found (suspended, deleted, or misspelled).` });
    }
    return {
      username: child.name,
      linkKarma: child.link_karma ?? 0,
      commentKarma: child.comment_karma ?? 0,
      createdAt: iso(child.created_utc),
      isMod: child.is_mod ?? false,
      isEmployee: child.is_employee ?? false,
      isVerifiedHuman: child.verified_human ?? false,
    };
  }

  async getUserContent(
    username: string,
    kind: "submitted" | "comments" | "overview",
    options: PageOptions,
  ): Promise<ListingResult<UserContentItem>> {
    const listing = await this.getJson<RedditListing<RedditCommentData | RedditPostData>>({
      path: `/user/${username}/${kind}`,
      auth: "app",
      cacheClass: "listing",
      query: { limit: options.limit, after: options.after },
    });
    const items: UserContentItem[] = [];
    for (const child of listing.data.children) {
      if (child.kind === "t3") items.push({ kind: "post", post: mapPost(child.data as RedditPostData) });
      else if (child.kind === "t1") items.push({ kind: "comment", comment: mapStandaloneComment(child.data as RedditCommentData) });
    }
    return { items, after: listing.data.after ?? undefined };
  }

  // ------------------------------------------------------- user-context reads

  async getMySaved(options: PageOptions): Promise<ListingResult<UserContentItem>> {
    // /user/{me}/saved requires the authenticated username for the path.
    const me = await this.getJson<RedditUserData>({
      path: "/api/v1/me",
      auth: "user",
      cacheClass: "none",
    });
    const listing = await this.getJson<RedditListing<RedditCommentData | RedditPostData>>({
      path: `/user/${me.name}/saved`,
      auth: "user",
      cacheClass: "none", // saved content is user-scoped; short TTL class "user" applies but stays user-keyed
      query: { limit: options.limit, after: options.after },
    });
    const items: UserContentItem[] = [];
    for (const child of listing.data.children) {
      if (child.kind === "t3") items.push({ kind: "post", post: mapPost(child.data as RedditPostData) });
      else if (child.kind === "t1") items.push({ kind: "comment", comment: mapStandaloneComment(child.data as RedditCommentData) });
    }
    return { items, after: listing.data.after ?? undefined };
  }

  async getInbox(box: "inbox" | "unread" | "messages", options: PageOptions): Promise<ListingResult<MessageItem>> {
    const path = box === "messages" ? "/message/messages" : `/message/${box}`;
    const listing = await this.getJson<RedditListing<RedditMessageData>>({
      path,
      auth: "user",
      cacheClass: "none",
      query: { limit: options.limit, after: options.after },
    });
    const items = listing.data.children
      .filter((c) => c.kind === "t4" || c.kind === "t1")
      .map((c) => mapMessage(c.data));
    return { items, after: listing.data.after ?? undefined };
  }

  async getFlairOptions(subreddit: string): Promise<{
    options: FlairOption[];
    current: { id: string | undefined; text: string | undefined };
  }> {
    const payload = await this.postForm<RedditFlairSelectorResponse>({
      path: `/r/${subreddit}/api/flairselector`,
      auth: "user",
      cacheClass: "none",
      form: {},
    });
    return {
      options: (payload.choices ?? []).map((choice) => ({
        id: choice.flair_template_id,
        text: choice.flair_text ?? undefined,
        editable: choice.flair_text_editable ?? false,
        maxEmojis: choice.max_emojis,
      })),
      current: {
        id: payload.current?.flair_template_id,
        text: payload.current?.flair_text ?? undefined,
      },
    };
  }

  // ------------------------------------------------------------------ writes

  async submitPost(input: SubmitPostInput): Promise<ContentRef> {
    const form: Record<string, string | number | boolean | undefined> = {
      api_type: "json",
      sr: input.subreddit,
      kind: input.kind === "self" ? "self" : "link",
      title: input.title,
      text: input.kind === "self" ? input.text : undefined,
      url: input.kind === "link" ? input.url : undefined,
      flair_id: input.flairId,
      nsfw: input.nsfw === true ? true : undefined,
      spoiler: input.spoiler === true ? true : undefined,
      sendreplies: input.sendReplies === false ? false : undefined,
      // V1: Reddit's own duplicate-post protection stays active by default.
      // Only an explicit `resubmit: true` overrides it, and the key is omitted
      // entirely otherwise (never sent as the string "undefined").
      ...(input.resubmit === true ? { resubmit: true } : {}),
    };
    const data = await this.rtJsonPost("/api/submit", form);
    const id = typeof data.id === "string" ? data.id : undefined;
    const url = typeof data.url === "string" ? data.url : undefined;
    if (!id) {
      throw new RedditError({ code: "PROTOCOL", message: "Reddit accepted the post but returned no id." });
    }
    return { thingId: id, url };
  }

  async submitComment(parentId: string, text: string): Promise<ContentRef> {
    const data = await this.rtJsonPost("/api/comment", {
      api_type: "json",
      thing_id: parentId,
      text,
    });
    const things = data.things as Array<{ data?: { id?: string; link_id?: string; permalink?: string } }> | undefined;
    const created = things?.find((t) => t.data?.id);
    if (!created?.data?.id) {
      throw new RedditError({ code: "PROTOCOL", message: "Reddit accepted the comment but returned no id." });
    }
    const permalink = created.data.permalink
      ? `${PERMALINK_BASE}${created.data.permalink}`
      : undefined;
    return { thingId: created.data.id, url: permalink };
  }

  async editContent(thingId: string, text: string): Promise<ContentRef> {
    const data = await this.rtJsonPost("/api/editusertext", {
      api_type: "json",
      thing_id: thingId,
      text,
    });
    const things = data.things as Array<{ data?: { id?: string; permalink?: string } }> | undefined;
    const edited = things?.find((t) => t.data?.id);
    return {
      thingId: edited?.data?.id ?? thingId,
      url: edited?.data?.permalink ? `${PERMALINK_BASE}${edited.data.permalink}` : undefined,
    };
  }

  async deleteContent(thingId: string): Promise<void> {
    await this.rtJsonPost("/api/del", { id: thingId });
  }

  async sendMessage(input: { to: string; subject: string; text: string }): Promise<void> {
    await this.rtJsonPost("/api/compose", {
      api_type: "json",
      to: input.to,
      subject: input.subject,
      text: input.text,
    });
  }

  async markInboxRead(): Promise<void> {
    await this.rtJsonPost("/api/read_all_messages", {});
  }

  async reportContent(input: { thingId: string; reason: string; customText?: string }): Promise<void> {
    await this.rtJsonPost("/api/report", {
      api_type: "json",
      thing_id: input.thingId,
      reason: input.reason,
      custom_text: input.customText,
    });
  }

  // ------------------------------------------------------------ interactions

  async vote(thingId: string, direction: "up" | "down" | "clear"): Promise<void> {
    const dir = direction === "up" ? 1 : direction === "down" ? -1 : 0;
    await this.rtJsonPost("/api/vote", { id: thingId, dir, rank: 2 }, true);
  }

  async save(thingId: string, category?: string): Promise<void> {
    await this.rtJsonPost("/api/save", { id: thingId, category }, true);
  }

  async unsave(thingId: string): Promise<void> {
    await this.rtJsonPost("/api/unsave", { id: thingId }, true);
  }

  async subscribe(subreddit: string): Promise<void> {
    await this.rtJsonPost("/api/subscribe", { action_name: "sub", sr_name: subreddit }, true);
  }

  async unsubscribe(subreddit: string): Promise<void> {
    await this.rtJsonPost("/api/subscribe", { action_name: "unsub", sr_name: subreddit }, true);
  }

  // -------------------------------------------------------------- moderation

  async getModeratedSubreddits(options: PageOptions): Promise<ListingResult<SubredditSummary>> {
    const listing = await this.getJson<RedditListing<RedditSubredditData>>({
      path: "/subreddits/mine/moderator",
      auth: "user",
      cacheClass: "listing",
      query: { limit: options.limit, after: options.after },
    });
    return {
      items: listing.data.children.map((c) => mapSubreddit(c.data)),
      after: listing.data.after ?? undefined,
    };
  }

  async getModQueue(
    subreddit: string,
    view: "modqueue" | "reports" | "unmoderated" | "edited" | "spam",
    options: PageOptions,
  ): Promise<ListingResult<ModQueueItem>> {
    const listing = await this.getJson<RedditListing<RedditCommentData | RedditPostData>>({
      path: `/r/${subreddit}/about/${view}`,
      auth: "user",
      cacheClass: "none",
      query: { limit: options.limit, after: options.after },
    });
    const items = listing.data.children.map((child) => mapQueueItem(child.kind, child.data));
    return { items, after: listing.data.after ?? undefined };
  }

  async approve(thingId: string): Promise<void> {
    await this.rtJsonPost("/api/approve", { id: thingId }, true);
  }

  async remove(thingId: string, spam: boolean): Promise<void> {
    await this.rtJsonPost("/api/remove", { id: thingId, spam: spam === true ? true : undefined }, true);
  }

  async getModLog(
    subreddit: string,
    options: PageOptions & { action?: string; mod?: string },
  ): Promise<ListingResult<ModLogEntry>> {
    const listing = await this.getJson<RedditListing<RedditModActionData>>({
      path: `/r/${subreddit}/about/log`,
      auth: "user",
      cacheClass: "none",
      query: { limit: options.limit, after: options.after, type: options.action, mod: options.mod },
    });
    return {
      items: listing.data.children.map((c) => mapModLog(c.data)),
      after: listing.data.after ?? undefined,
    };
  }

  async getBannedUsers(subreddit: string, options: PageOptions): Promise<ListingResult<BannedUser>> {
    const listing = await this.getJson<RedditListing<RedditBannedUserData>>({
      path: `/r/${subreddit}/about/banned`,
      auth: "user",
      cacheClass: "none",
      query: { limit: options.limit, after: options.after },
    });
    return {
      items: listing.data.children.map((c) => mapBannedUser(c.data)),
      after: listing.data.after ?? undefined,
    };
  }

  async banUser(input: {
    subreddit: string;
    username: string;
    durationDays?: number;
    reason?: string;
    note?: string;
    messageToUser?: string;
  }): Promise<void> {
    await this.rtJsonPost(`/r/${input.subreddit}/api/friend`, {
      api_type: "json",
      type: "ban",
      name: input.username,
      duration: input.durationDays,
      ban_reason: input.reason,
      note: input.note,
      ban_message: input.messageToUser,
    });
  }

  async unbanUser(subreddit: string, username: string): Promise<void> {
    await this.rtJsonPost(`/r/${subreddit}/api/unfriend`, {
      api_type: "json",
      type: "ban",
      name: username,
    });
  }

  async muteUser(subreddit: string, username: string, note?: string): Promise<void> {
    await this.rtJsonPost(`/r/${subreddit}/api/friend`, {
      api_type: "json",
      type: "muted",
      name: username,
      note,
    });
  }

  async getModmail(
    subreddit: string,
    options: PageOptions & { state?: string },
  ): Promise<ListingResult<ModmailConversation>> {
    const payload = await this.getJson<RedditModmailConversationsResponse>({
      path: "/api/mod/conversations",
      auth: "user",
      cacheClass: "none",
      query: {
        entity: subreddit,
        limit: options.limit,
        after: options.after,
        state: options.state && options.state !== "all" ? options.state : undefined,
        sort: "recent",
      },
    });
    const conversations = Object.values(payload.conversations ?? {});
    const messages = payload.messages ?? {};
    const items = conversations.map((conversation) => {
      const convMessages: ModmailMessage[] = (conversation.objIds ?? [])
        .filter((obj) => obj.key === "messages")
        .map((obj) => messages[obj.id])
        .filter((m): m is NonNullable<(typeof messages)[string]> => Boolean(m))
        .map(mapModmailConversationMessage);
      return {
        id: conversation.id,
        subject: conversation.subject,
        state: conversation.state,
        lastUpdated: isoOpt(conversation.lastUpdated),
        participantCount: conversation.participantCount,
        messages: convMessages,
      };
    });
    return {
      items,
      // Modmail uses its own cursor semantics; approximate with count-based anchor.
      after: undefined,
    };
  }

  async replyModmail(conversationId: string, body: string, isInternal: boolean): Promise<ModmailReplyResult> {
    const payload = await this.postForm<RedditModmailConversationResponse>({
      path: `/api/mod/conversations/${conversationId}`,
      auth: "user",
      cacheClass: "none",
      form: { body, isAuthorHidden: isInternal === true ? true : undefined, isInternal: isInternal === true ? true : undefined },
    });
    return { conversationId: payload.conversation?.id ?? conversationId };
  }

  async distinguish(thingId: string, how: "yes" | "no" | "admin", sticky: boolean): Promise<void> {
    await this.rtJsonPost("/api/distinguish", {
      api_type: "json",
      id: thingId,
      how,
      sticky: how !== "no" && sticky === true ? true : undefined,
    });
  }

  async setPostState(input: {
    thingId: string;
    locked?: boolean;
    sticky?: boolean;
    nsfw?: boolean;
    spoiler?: boolean;
  }): Promise<void> {
    if (input.locked === true) await this.rtJsonPost("/api/lock", { id: input.thingId }, true);
    else if (input.locked === false) await this.rtJsonPost("/api/unlock", { id: input.thingId }, true);

    if (input.sticky === true) {
      await this.rtJsonPost("/api/set_subreddit_sticky", { api_type: "json", id: input.thingId, state: true }, true);
    } else if (input.sticky === false) {
      await this.rtJsonPost("/api/set_subreddit_sticky", { api_type: "json", id: input.thingId, state: false }, true);
    }

    if (input.nsfw === true) await this.rtJsonPost("/api/marknsfw", { id: input.thingId }, true);
    else if (input.nsfw === false) await this.rtJsonPost("/api/unmarknsfw", { id: input.thingId }, true);

    if (input.spoiler === true) await this.rtJsonPost("/api/spoiler", { id: input.thingId }, true);
    else if (input.spoiler === false) await this.rtJsonPost("/api/unspoiler", { id: input.thingId }, true);
  }

  /** POST helper that asserts the RtJson error envelope and returns json.data. */
  private async rtJsonPost(
    path: string,
    form: Record<string, string | number | boolean | undefined>,
    emptyOk = false,
  ): Promise<Record<string, unknown>> {
    const payload = await this.postForm<RtJson | Record<string, never>>({
      path,
      auth: "user",
      cacheClass: "none",
      form,
    });
    if (emptyOk && (payload === null || payload === undefined || Object.keys(payload).length === 0)) {
      return {}; // endpoints like /api/vote return {} on success
    }
    if ((payload as RtJson)?.json !== undefined) {
      return assertRtJsonOk(payload as RtJson, { path });
    }
    if ((payload as RtJson)?.jquery !== undefined) {
      return {};
    }
    return payload as Record<string, unknown>;
  }
}
