/**
 * Raw Reddit Data API response shapes (the wire format of oauth.reddit.com).
 * Field names match Reddit exactly; optional fields are genuinely optional
 * in the wild (deleted content, quarantined subs, etc.).
 */

export interface RedditListing<T> {
  kind: "Listing";
  data: {
    after?: string | null;
    before?: string | null;
    children: Array<{ kind: string; data: T }>;
  };
}

export interface RedditThing {
  kind: string;
  data: unknown;
}

/** t3 — link/post */
export interface RedditPostData {
  id: string;
  name: string; // t3_xxx
  subreddit: string;
  title: string;
  author?: string | null; // [deleted] on deletion
  selftext?: string | null;
  url_overridden_by_dest?: string | null;
  permalink: string;
  score: number;
  upvote_ratio?: number;
  num_comments: number;
  created_utc: number;
  edited?: boolean | number;
  over_18?: boolean;
  spoiler?: boolean;
  locked?: boolean;
  archived?: boolean;
  stickied?: boolean;
  distinguished?: string | null;
  link_flair_text?: string | null;
  link_flair_template_id?: string | null;
  is_self?: boolean;
  domain?: string;
  subreddit_subscribers?: number;
  quarantine?: boolean;
  removed_by_category?: string | null;
  banned_by?: string | null;
  gilded?: number;
  ups?: number;
  downs?: number;
}

/** t1 — comment */
export interface RedditCommentData {
  id: string;
  name: string; // t1_xxx
  author?: string | null;
  body?: string | null;
  body_html?: string | null;
  score: number;
  score_hidden?: boolean;
  created_utc: number;
  edited?: boolean | number;
  replies?: RedditListing<RedditCommentData> | string | null; // "" when collapsed
  link_id: string;
  /** Parent fullname (t1_... or t3_...); present on /api/morechildren things. */
  parent_id?: string;
  permalink: string;
  subreddit: string;
  is_submitter?: boolean;
  distinguished?: string | null;
  stickied?: boolean;
  depth?: number;
  collapsed?: boolean;
  locked?: boolean;
  banned_by?: string | null;
}

/** "more" placeholder returned inside a comment replies listing. */
export interface RedditMoreData {
  id: string;
  name?: string;
  /** Parent fullname: t3_post for top-level, t1_comment otherwise. */
  parent_id: string;
  /** Total number of hidden replies Reddit reports under this placeholder. */
  count?: number;
  /** Base36 IDs to send to /api/morechildren (may be a subset of `count`). */
  children: string[];
}

/** /api/morechildren response: json.data.things contains t1 comment things. */
export interface RedditMoreChildrenResponse {
  json?: {
    errors?: Array<[string, string, string]>;
    data?: { things?: Array<{ kind: string; data: RedditCommentData }> };
  };
}

/** t2 — account */
export interface RedditUserData {
  name: string;
  id: string;
  created_utc: number;
  link_karma: number;
  comment_karma: number;
  total_karma?: number;
  is_mod?: boolean;
  is_gold?: boolean;
  is_employee?: boolean;
  verified?: boolean;
  has_verified_email?: boolean;
  icon_img?: string;
  subreddit?: { title?: string; public_description?: string } | null;
  verified_human?: boolean;
}

/** t5 — subreddit */
export interface RedditSubredditData {
  display_name: string;
  display_name_prefixed?: string;
  title?: string;
  public_description?: string;
  description?: string;
  subscribers?: number;
  active_user_count?: number | null;
  accounts_active?: number | null;
  over18?: boolean;
  created_utc?: number;
  url?: string;
  submission_type?: string;
  lang?: string;
  subreddit_type?: string;
  quarantine?: boolean;
  user_is_banned?: boolean;
  user_is_moderator?: boolean;
  user_is_subscriber?: boolean | null;
  accept_followers?: boolean;
}

/** t4 / t1 in message listings — private message or comment reply */
export interface RedditMessageData {
  id: string;
  name: string;
  author?: string | null;
  dest?: string;
  subject?: string;
  body?: string;
  body_html?: string | null;
  created_utc: number;
  subreddit?: string | null;
  link_title?: string | null;
  context?: string;
  parent_id?: string;
  was_comment?: boolean;
  new?: boolean;
  likes?: boolean | null;
  type?: string; // "t4" for PMs, "t1" for comment replies in some listings
  replies?: RedditListing<RedditMessageData> | string | null;
  distinguished?: string | null;
  num_comments?: number;
}

/** /r/{sub}/about/rules response */
export interface RedditRulesResponse {
  rules: Array<{
    short_name: string;
    description?: string | null;
    violation_reason?: string | null;
    description_html?: string | null;
    priority?: number;
  }>;
  site_rules?: string[];
}

/** /api/flairselector response (POST) */
export interface RedditFlairSelectorResponse {
  choices?: Array<{
    flair_template_id: string;
    flair_text?: string | null;
    flair_css_class?: string | null;
    flair_position?: string;
    flair_text_editable?: boolean;
    max_emojis?: number;
  }>;
  current?: { flair_template_id?: string; flair_text?: string | null } | null;
}

/** RtJson envelope returned by most POST endpoints (HTTP 200 even on logical errors) */
export interface RtJson {
  json?: {
    errors?: Array<[string, string, string]>; // [field, message, reasonCode]
    data?: Record<string, unknown>;
  };
  jquery?: unknown[];
}

/** /api/v1/me */
export interface RedditMeData extends RedditUserData {
  pref_nightmode?: boolean;
  has_mod_mail?: boolean;
  in_beta?: boolean;
}

/** mod action (t6) from /r/{sub}/about/log */
export interface RedditModActionData {
  id: string;
  action: string;
  created_utc: number;
  mod?: string | null; // id36 of the moderator, or "AutoModerator"
  mod_id36?: string;
  target_title?: string | null;
  target_permalink?: string | null;
  target_author?: string | null;
  target_body?: string | null;
  target_fullname?: string | null;
  details?: string | null;
  description?: string | null;
  subreddit?: string;
  sr_id36?: string;
}

/** banned-user listing item from /r/{sub}/about/banned */
export interface RedditBannedUserData {
  name: string;
  id: string;
  date?: number;
  note?: string | null;
  how_long?: number | null; // days remaining, null = permanent
  rel_id?: string;
}

/** new modmail conversation list from /api/mod/conversations */
export interface RedditModmailConversationsResponse {
  conversations?: Record<
    string,
    {
      id: string;
      subject?: string;
      state?: number;
      lastUpdated?: number;
      lastUserUpdate?: number | null;
      lastModUpdate?: number | null;
      numMessages?: number;
      participantCount?: number;
      isAuto?: boolean;
      objIds?: Array<{ id: string; key: string }>;
      authors?: Array<{ name?: string; isMod?: boolean; isOp?: boolean; isParticipant?: boolean; isHidden?: boolean }>;
      owner?: Record<string, unknown>;
    }
  >;
  messages?: Record<
    string,
    { id: string; author?: { name?: string; isMod?: boolean; isHidden?: boolean }; body?: string; date?: number; isInternal?: boolean }
  >;
}

/** new modmail single conversation (reply response) */
export interface RedditModmailConversationResponse {
  conversation?: {
    id: string;
    subject?: string;
    state?: number;
    lastUpdated?: number;
  };
}

/** OAuth token endpoint responses */
export interface RedditTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  scope?: string;
  refresh_token?: string;
  error?: string;
}

/** /api/v1/scopes (used by the scope probe in `doctor`) */
export interface RedditScopesResponse {
  scopes?: Record<string, { id: number; name: string; description: string }>;
}
