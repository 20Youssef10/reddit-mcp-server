/**
 * NSFW policy service (plan FR-10): `ask` (default) / `never` / `always`.
 *
 * - Listings: NSFW items are filtered out with an omission note (count).
 * - Detail tools: under `ask`, the caller may pass allowNsfw=true after the
 *   human has explicitly opted in; under `never` content is always withheld.
 */

import type { NsfwPolicy } from "../config/index.js";

export interface NsfwFilterResult<T> {
  items: T[];
  omittedNsfw: number;
}

export class NsfwPolicyService {
  constructor(private readonly policy: NsfwPolicy) {}

  get mode(): NsfwPolicy {
    return this.policy;
  }

  /** Filter NSFW items out of a listing. */
  filterListing<T extends { nsfw: boolean }>(items: T[]): NsfwFilterResult<T> {
    if (this.policy === "always") return { items, omittedNsfw: 0 };
    const kept = items.filter((item) => this.includesInListing(item.nsfw));
    return { items: kept, omittedNsfw: items.length - kept.length };
  }

  /** Whether an item with the given NSFW flag belongs in a listing. */
  includesInListing(nsfw: boolean): boolean {
    if (this.policy === "always") return true;
    return !nsfw;
  }

  /** Whether a body may be shown for an NSFW item. */
  allowsContent(nsfw: boolean, allowNsfw: boolean | undefined): boolean {
    if (!nsfw) return true;
    if (this.policy === "always") return true;
    if (this.policy === "never") return false;
    return allowNsfw === true;
  }

  /** Marker text used in place of withheld content. */
  withheldMarker(): string {
    return "[NSFW content withheld — the subreddit/post is marked 18+]";
  }

  listingNote(omitted: number): string | undefined {
    if (omitted <= 0) return undefined;
    return `${omitted} item${omitted === 1 ? "" : "s"} omitted (NSFW)`;
  }
}

export const NSFW_ASK_INPUT_DESCRIPTION =
  "Set to true only when the human has explicitly asked to include 18+/NSFW content. " +
  "Under the default 'ask' policy NSFW bodies are withheld unless this is true.";
