import { z } from "zod";

/**
 * Input validation primitives (plan §11.4).
 *
 * - subreddit names: ^[A-Za-z0-9][A-Za-z0-9_]{1,20}$ plus the well-known
 *   aliases (all, popular, mod, ...) and multi-reddit forms (sub+sub,
 *   u/name/m/multi)
 * - thing ids: t[1-9]_[a-z0-9]+
 * - usernames: ^[A-Za-z0-9_-]{3,20}$
 * - numeric bounds: limits <= 100, depth <= 10, ban durations <= 999 days
 * - body lengths <= 40,000 chars (Reddit's selftext limit)
 */

export const SUBREDDIT_ALIASES = new Set([
  "all",
  "popular",
  "mod",
  "mine",
  "friends",
  "myrandom",
  "random",
  "randnsfw",
]);

/** A single subreddit name (with alias support), e.g. "MachineLearning" or "all". */
export const SubredditNameSchema = z
  .string()
  .trim()
  .min(2)
  .max(21)
  .refine(
    (v) => {
      const stripped = v.replace(/^r\//i, "");
      return SUBREDDIT_ALIASES.has(stripped.toLowerCase()) || /^[A-Za-z0-9][A-Za-z0-9_]{1,20}$/.test(stripped);
    },
    "Subreddit name must be 2-21 characters of letters, digits, underscore (or a known alias such as all/popular)",
  )
  .transform((v) => v.replace(/^r\//i, ""));

/** A subreddit listing target: single, multi (a+b), or user multireddit (u/name/m/multi). */
export const SubredditTargetSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .refine(
    (v) => {
      const stripped = v.replace(/^r\//i, "");
      if (/^[A-Za-z0-9][A-Za-z0-9_]{1,20}$/.test(stripped)) return true;
      if (SUBREDDIT_ALIASES.has(stripped.toLowerCase())) return true;
      // multi-subreddit: sub+sub(+sub...), each component a valid name/alias
      if (stripped.includes("+")) {
        return stripped.split("+").every((c) => {
          const t = c.trim();
          return t.length >= 2 && (/^[A-Za-z0-9][A-Za-z0-9_]{1,20}$/.test(t) || SUBREDDIT_ALIASES.has(t.toLowerCase()));
        });
      }
      // user multireddit: u/<user>/m/<multi> or /user/<user>/m/<multi>
      return /^\/?u\/[A-Za-z0-9_-]{3,20}\/m\/[A-Za-z0-9_]{1,50}$/.test(stripped);
    },
    "Invalid subreddit target: use a name (r/MachineLearning), a multi (a+b), or a user multireddit (u/name/m/multi)",
  )
  .transform((v) => v.replace(/^r\//i, "").replace(/^\//, ""));

export const ThingIdSchema = z
  .string()
  .trim()
  .regex(
    /^t[1-9]_[a-z0-9]{2,12}$/,
    "Thing id must be a Reddit fullname like t3_abc123 (post) or t1_abc123 (comment)",
  );

/** A bare post/comment id without the type prefix. */
export const Base36IdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9]{3,12}$/, "Id must be 3-12 base36 characters");

export const UsernameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{3,20}$/, "Username must be 3-20 characters (letters, digits, -, _)");

export const SortFeedSchema = z.enum(["hot", "new", "top", "rising", "controversial", "best"]);
export type SortFeed = z.infer<typeof SortFeedSchema>;
export const TimeRangeSchema = z.enum(["hour", "day", "week", "month", "year", "all"]);
export type TimeRange = z.infer<typeof TimeRangeSchema>;
export const CommentSortSchema = z.enum(["best", "top", "new", "controversial", "old", "q&a"]);
export type CommentSort = z.infer<typeof CommentSortSchema>;
export const SearchSortSchema = z.enum(["relevance", "hot", "top", "new", "comments"]);
export type SearchSort = z.infer<typeof SearchSortSchema>;
export const ModQueueViewSchema = z.enum(["modqueue", "reports", "unmoderated", "edited", "spam"]);
export type ModQueueView = z.infer<typeof ModQueueViewSchema>;
export const UserContentKindSchema = z.enum(["submitted", "comments", "overview"]);
export type UserContentKind = z.infer<typeof UserContentKindSchema>;
export const InboxBoxSchema = z.enum(["inbox", "unread", "messages"]);
export type InboxBox = z.infer<typeof InboxBoxSchema>;
export const VoteDirectionSchema = z.enum(["up", "down", "clear"]);
export const DistinguishHowSchema = z.enum(["yes", "no", "admin"]);
export const ModmailStateSchema = z.enum(["all", "archived", "highlighted", "inprogress", "mod", "new", "notifications"]);
export const ModLogActionSchema = z
  .string()
  .trim()
  .max(50)
  .regex(/^[a-z]+$/, "Mod log action must be a lowercase action name like approvelink or removelink");

export const ListingLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(100)
  .describe("Maximum number of items to return (1-100)");

export const CommentLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(100)
  .describe("Maximum number of comments to return (1-100)");

export const CommentDepthSchema = z
  .number()
  .int()
  .min(1)
  .max(10)
  .describe("Maximum comment tree depth (1-10)");

export const BanDurationDaysSchema = z
  .number()
  .int()
  .min(1)
  .max(999)
  .describe("Ban duration in days (1-999); omit for permanent");

export const CursorSchema = z
  .string()
  .min(1)
  .max(256)
  .describe("Opaque pagination cursor from a previous result's nextCursor field");

export const BodyTextSchema = z
  .string()
  .min(1)
  .max(40_000, "Text exceeds Reddit's 40,000 character limit");

export const TitleSchema = z
  .string()
  .min(1)
  .max(300, "Title exceeds Reddit's 300 character limit");

export const MessageSubjectSchema = z
  .string()
  .min(1)
  .max(100, "Subject exceeds Reddit's 100 character limit");

/**
 * Parse a reddit.com permalink or short link into a post reference
 * (SSRF control: only Reddit hosts are accepted; no fetching happens here).
 * Accepted forms:
 *   https://www.reddit.com/r/{sub}/comments/{id}/...
 *   https://old.reddit.com/r/{sub}/comments/{id}/...
 *   https://reddit.com/comments/{id}/...
 *   https://redd.it/{id}
 */
const REDDIT_HOSTS = new Set([
  "reddit.com",
  "www.reddit.com",
  "old.reddit.com",
  "new.reddit.com",
  "np.reddit.com",
  "m.reddit.com",
  "sh.reddit.com",
  "redd.it",
  "www.redd.it",
]);

export interface ParsedRedditPostUrl {
  postId: string;
  subreddit?: string;
}

export function parseRedditPostUrl(input: string): ParsedRedditPostUrl | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!REDDIT_HOSTS.has(url.hostname.toLowerCase())) return null;

  if (url.hostname.toLowerCase().endsWith("redd.it")) {
    const id = url.pathname.replace(/^\//, "").split("/")[0] ?? "";
    return /^[a-z0-9]{3,12}$/.test(id) ? { postId: id } : null;
  }

  const segments = url.pathname.split("/").filter((s) => s.length > 0);
  // /r/{sub}/comments/{id}[/{title}[/{commentId}]] | /comments/{id}/...
  const commentsIndex = segments.indexOf("comments");
  if (commentsIndex === -1) return null;
  const id = segments[commentsIndex + 1] ?? "";
  if (!/^[a-z0-9]{3,12}$/.test(id)) return null;
  const subreddit =
    commentsIndex >= 2 && segments[commentsIndex - 2] === "r"
      ? segments[commentsIndex - 1]
      : undefined;
  return { postId: id, subreddit };
}
