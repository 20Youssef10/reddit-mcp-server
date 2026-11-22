/**
 * Reddit API response fixture builders.
 *
 * Hand-authored from the canonical Data API wire shapes (reddit.com/dev/api,
 * PRAW's implementation, and the surveyed MCP servers). Structure matches the
 * live API exactly (kind/data envelopes, t1..t6 types, RtJson wrappers) so
 * every test doubles as an API-shape regression check. Real responses could
 * not be recorded (no credentials in CI) — see the implementation report.
 */

import type {
  RedditCommentData,
  RedditListing,
  RedditPostData,
  RedditSubredditData,
  RedditUserData,
  RedditMessageData,
  RedditMoreData,
  RedditRulesResponse,
  RtJson,
} from "../../src/reddit/types.js";

let counter = 0;
function nextId(): string {
  counter += 1;
  return `abc${counter.toString(36).padStart(4, "0")}`;
}

export function postFixture(overrides: Partial<RedditPostData> = {}): RedditPostData {
  const id = overrides.id ?? nextId();
  return {
    id,
    name: `t3_${id}`,
    subreddit: "MachineLearning",
    title: "A great paper about retrieval-augmented generation",
    author: "researcher_42",
    selftext: "The paper compares RAG approaches across 12 benchmarks.",
    url_overridden_by_dest: null,
    permalink: `/r/MachineLearning/comments/${id}/a_great_paper_about_rag/`,
    score: 128,
    upvote_ratio: 0.94,
    num_comments: 27,
    created_utc: 1_760_000_000,
    edited: false,
    over_18: false,
    spoiler: false,
    locked: false,
    archived: false,
    stickied: false,
    distinguished: null,
    link_flair_text: "Research",
    link_flair_template_id: "flair_123",
    is_self: true,
    domain: "self.MachineLearning",
    subreddit_subscribers: 2_000_000,
    ...overrides,
  };
}

export function commentFixture(overrides: Partial<RedditCommentData> = {}): RedditCommentData {
  const id = overrides.id ?? nextId();
  return {
    id,
    name: `t1_${id}`,
    author: "helpful_commenter",
    body: "Solid write-up. The ablation table is the key result.",
    score: 42,
    created_utc: 1_760_001_000,
    edited: false,
    replies: "",
    link_id: "t3_abc0001",
    permalink: `/r/MachineLearning/comments/abc0001/x/comment/${id}/`,
    subreddit: "MachineLearning",
    is_submitter: false,
    stickied: false,
    ...overrides,
  };
}

export function listingFixture<T>(
  children: Array<{ kind: string; data: T }>,
  after?: string,
): RedditListing<T> {
  return {
    kind: "Listing",
    data: { after: after ?? null, before: null, children },
  };
}

export function postListing(posts: RedditPostData[], after?: string): RedditListing<RedditPostData> {
  return listingFixture(posts.map((p) => ({ kind: "t3", data: p })), after);
}

export function subredditFixture(overrides: Partial<RedditSubredditData> = {}): RedditSubredditData {
  return {
    display_name: "MachineLearning",
    title: "Machine Learning",
    public_description: "A community for ML research and practice.",
    subscribers: 2_000_000,
    active_user_count: 1_234,
    over18: false,
    created_utc: 1_200_000_000,
    url: "/r/MachineLearning/",
    submission_type: "any",
    lang: "en",
    subreddit_type: "public",
    quarantine: false,
    user_is_subscriber: null,
    ...overrides,
  };
}

export function userFixture(overrides: Partial<RedditUserData> = {}): RedditUserData {
  return {
    name: "researcher_42",
    id: "u123",
    created_utc: 1_400_000_000,
    link_karma: 5_432,
    comment_karma: 21_087,
    is_mod: false,
    is_gold: false,
    is_employee: false,
    has_verified_email: true,
    verified_human: true,
    ...overrides,
  };
}

export function messageFixture(overrides: Partial<RedditMessageData> = {}): RedditMessageData {
  const id = overrides.id ?? nextId();
  return {
    id,
    name: `t4_${id}`,
    author: "friendly_user",
    dest: "researcher_42",
    subject: "Question about your post",
    body: "Could you share the dataset link?",
    created_utc: 1_760_100_000,
    new: true,
    was_comment: false,
    type: "t4",
    ...overrides,
  };
}

export function rulesFixture(): RedditRulesResponse {
  return {
    rules: [
      {
        short_name: "Be civil",
        description: "Attacks on people are not allowed.",
        violation_reason: "Uncivil",
        priority: 0,
      },
      {
        short_name: "No surveys without approval",
        description: null,
        violation_reason: "Unapproved survey",
        priority: 1,
      },
    ],
    site_rules: ["spam", "personal information"],
  };
}

export function rtJsonOk(data: Record<string, unknown> = {}): RtJson {
  return { json: { errors: [], data } };
}

export function rtJsonError(field: string, message: string): RtJson {
  return { json: { errors: [[field, message, "RATELIMIT_FIELD"]] } };
}

export function tokenResponseFixture(overrides: Partial<{ access_token: string; refresh_token?: string; expires_in: number; scope: string }> = {}) {
  return {
    access_token: "access-token-xyz",
    token_type: "bearer",
    expires_in: 3600,
    scope: "identity read",
    ...overrides,
  };
}

/** Build a comment tree fixture: n top-level comments, each with m replies. */
export function commentTreeFixture(topLevel: number, repliesPerComment: number): RedditListing<RedditCommentData> {
  const topLevelComments: Array<{ kind: string; data: RedditCommentData }> = [];
  for (let i = 0; i < topLevel; i += 1) {
    const top = commentFixture({ id: `top${i}` });
    const replies = Array.from({ length: repliesPerComment }, (_unused, j) =>
      commentFixture({ id: `reply${i}_${j}`, link_id: top.link_id }),
    );
    top.replies = listingFixture(replies.map((r) => ({ kind: "t1", data: r })));
    topLevelComments.push({ kind: "t1", data: top });
  }
  return listingFixture(topLevelComments);
}

/** Standard thread payload: [postListing, commentListing] as /comments returns. */
export function threadFixture(post: RedditPostData, comments: RedditListing<RedditCommentData>) {
  return [
    postListing([post]),
    comments,
  ];
}

/** Options for {@link threadWithMoreFixture}. */
export interface ThreadWithMoreOptions {
  /** Base36 IDs Reddit advertises under the "more" placeholder. */
  moreIds: string[];
  /** Parent fullname for the placeholder (defaults to the post). */
  parentId?: string;
  /** Reddit-reported hidden count (may exceed the visible ID list). */
  count?: number;
  /** Number of ordinary top-level comments to include. */
  topLevel?: number;
}

/**
 * Thread payload containing a `kind: "more"` placeholder (C2). The placeholder
 * is a sibling of the top-level comments so it is collected on the first pass.
 */
export function threadWithMoreFixture(post: RedditPostData, options: ThreadWithMoreOptions) {
  const tops = Array.from({ length: options.topLevel ?? 1 }, (_unused, i) => {
    const top = commentFixture({ id: `visible${i}`, parent_id: post.name });
    top.replies = "";
    return { kind: "t1", data: top };
  });
  const more: { kind: string; data: RedditMoreData } = {
    kind: "more",
    data: {
      id: "more1",
      name: "t1_more1",
      parent_id: options.parentId ?? post.name,
      count: options.count ?? options.moreIds.length,
      children: options.moreIds,
    },
  };
  return [
    postListing([post]),
    listingFixture([...tops, more] as Array<{ kind: string; data: unknown }>),
  ];
}

/** Build a /api/morechildren response for the requested IDs. */
export function moreChildrenResponse(ids: string[], parentId?: string) {
  return {
    json: {
      errors: [],
      data: {
        things: ids.map((id) => ({
          kind: "t1",
          data: commentFixture({ id, parent_id: parentId ?? "t3_abc0001" }),
        })),
      },
    },
  };
}
