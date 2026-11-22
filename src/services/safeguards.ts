/**
 * Write safeguards (plan FR-14): per-hour caps and minimum spacing enforced
 * server-side before any content-creating mutation reaches Reddit.
 *
 * Caps (defaults from Appendix C): 5 posts/h, 30 comments/h, 10 messages/h.
 * Spacing: >= 15s between any two content-creating mutations (posts,
 * comments, edits, messages) — adopted from reddit-mcp-buddy's proven values.
 *
 * Non-content mutations (delete/report/mark-read), interactions and mod
 * actions are NOT capped: they are covered by the rate limiter, the audit
 * log, and (for mod actions) the moderation gate. Rationale documented in
 * docs/architecture.md.
 */

import type { SafeguardSettings } from "../config/index.js";
import { RedditError } from "../reddit/errors.js";

export type SafeguardCategory = "post" | "comment" | "message" | "edit";

export class SafeguardService {
  private readonly settings: SafeguardSettings;
  private readonly now: () => number;
  private readonly history = new Map<SafeguardCategory, number[]>();
  private lastMutationAt = 0;

  constructor(settings: SafeguardSettings, now: () => number = Date.now) {
    this.settings = settings;
    this.now = now;
  }

  /**
   * Throws a RATE_LIMITED RedditError when the action would exceed its cap
   * or violate the minimum spacing.
   */
  check(category: SafeguardCategory): void {
    const now = this.now();
    if (this.lastMutationAt > 0) {
      const since = now - this.lastMutationAt;
      if (since < this.settings.minIntervalMs) {
        const waitMs = this.settings.minIntervalMs - since;
        throw new RedditError({
          code: "RATE_LIMITED",
          message:
            `Write safeguard: minimum interval between content-creating actions is ` +
            `${Math.round(this.settings.minIntervalMs / 1000)}s. Wait ${Math.ceil(waitMs / 1000)}s and retry.`,
          retryAfterMs: waitMs,
        });
      }
    }

    const cap = this.capFor(category);
    const windowStart = now - 3_600_000;
    const timestamps = (this.history.get(category) ?? []).filter((t) => t > windowStart);
    if (timestamps.length >= cap) {
      const oldest = timestamps[0] ?? now;
      const retryInMs = oldest + 3_600_000 - now;
      throw new RedditError({
        code: "RATE_LIMITED",
        message:
          `Write safeguard: hourly cap reached for ${category}s (${cap}/h). ` +
          `The cap resets in ~${Math.max(1, Math.ceil(retryInMs / 60_000))} minute(s).`,
        retryAfterMs: Math.max(retryInMs, 1_000),
      });
    }
  }

  /** Record a successful mutation for future cap checks. */
  record(category: SafeguardCategory): void {
    const now = this.now();
    this.lastMutationAt = now;
    const list = this.history.get(category) ?? [];
    list.push(now);
    this.history.set(category, list);
  }

  private capFor(category: SafeguardCategory): number {
    switch (category) {
      case "post":
        return this.settings.postsPerHour;
      case "comment":
      case "edit":
        return this.settings.commentsPerHour;
      case "message":
        return this.settings.messagesPerHour;
    }
  }
}
