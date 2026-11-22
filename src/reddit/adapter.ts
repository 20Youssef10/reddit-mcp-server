/**
 * RedditApiAdapter — the sole implementation of RedditDataPort (plan §10.2).
 * Maps domain operations to Reddit Data API REST endpoints. All endpoint
 * knowledge lives here (and nowhere else) so the data source stays swappable
 * after the public Data API sunset (March 2027).
 */

import type {
  BannedUser,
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

export class RedditApiAdapter implements RedditDataPort {
  private readonly rest: RestClient;

  constructor(rest: RestClient) {
    this.rest = rest;
  }

  // ---------------------------------------------------------------- identity

  async getMyIdentity(): Promise<RedditIdentity> {
    const data = await this.rest.getJson<RedditUserData>({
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
    const listing = await this.rest.getJson<RedditListing<RedditSubredditData>>({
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
    const listing = await this.rest.getJson<RedditListing<RedditSubredditData>>({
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
    const payload = await this.rest.getJson<RedditRulesResponse>({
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
    const listing = await this.rest.getJson<RedditListing<RedditPostData>>({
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
    options: { commentLimit?: number; commentDepth?: number; sort?: string },
  ): Promise<Thread> {
    const sub = subreddit ?? "all";
    const payload = await this.rest.getJson<RedditListing<unknown>[]>({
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
    const { comments, omitted } = flattenComments(
      (commentListing?.data?.children ?? []).filter((c) => c.kind === "t1"),
      postChild.data.name,
      0,
      options.commentDepth ?? 10,
    );
    return { post: mapPost(postChild.data), comments, omittedCount: omitted };
  }

  async searchPosts(input: {
    query: string;
    subreddit?: string;
    sort: string;
    time: string | undefined;
    options: PageOptions;
  }): Promise<ListingResult<Post>> {
    const path = input.subreddit ? `/r/${input.subreddit}/search` : "/search";
    const listing = await this.rest.getJson<RedditListing<RedditPostData>>({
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
      const payload = await this.rest.getJson<{ names?: string[] }>({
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
    const listing = await this.rest.getJson<RedditListing<RedditSubredditData>>({
      path: "/subreddits/search",
      auth: "app",
      cacheClass: "listing",
      query: { q: query, limit: 25 },
    });
    return listing.data.children.map((c) => mapSubreddit(c.data));
  }

  async getUserProfile(username: string): Promise<UserSummary> {
    const listing = await this.rest.getJson<RedditListing<RedditUserData>>({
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
    const listing = await this.rest.getJson<RedditListing<RedditCommentData | RedditPostData>>({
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
    const me = await this.rest.getJson<RedditUserData>({
      path: "/api/v1/me",
      auth: "user",
      cacheClass: "none",
    });
    const listing = await this.rest.getJson<RedditListing<RedditCommentData | RedditPostData>>({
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
    const listing = await this.rest.getJson<RedditListing<RedditMessageData>>({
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
    const payload = await this.rest.postForm<RedditFlairSelectorResponse>({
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
      resubmit: true,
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
    const listing = await this.rest.getJson<RedditListing<RedditSubredditData>>({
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
    const listing = await this.rest.getJson<RedditListing<RedditCommentData | RedditPostData>>({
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
    const listing = await this.rest.getJson<RedditListing<RedditModActionData>>({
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
    const listing = await this.rest.getJson<RedditListing<RedditBannedUserData>>({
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
    const payload = await this.rest.getJson<RedditModmailConversationsResponse>({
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
    const payload = await this.rest.postForm<RedditModmailConversationResponse>({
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
    const payload = await this.rest.postForm<RtJson | Record<string, never>>({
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
