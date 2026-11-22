/**
 * TTL + LRU cache for Reddit GET responses (plan FR-15):
 * - per-content-class TTLs (listings 30s, post detail 10s, subreddit info 5min,
 *   rules 1h, user 60s)
 * - keys are auth-mode-scoped so user data never bleeds across auth contexts
 * - bounded size with LRU eviction
 */

import type { CacheSettings } from "../config/index.js";
import type { CacheClass } from "../reddit/rest-client.js";

interface Entry {
  value: unknown;
  expiresAt: number;
  /** LRU tick incremented on access. */
  lastUsed: number;
}

/** App/public cache keys always start with this prefix. */
export const APP_KEY_PREFIX = "app:";
/** User-scoped key marker. Legacy stdio keys start with this; principal keys contain it. */
export const USER_KEY_MARKER = ":user:";

/**
 * Namespace-aware cache key for a user-scoped Reddit response.
 *
 * - With a principal: `<principalId>:user:<auth>:<url>` — two principals can
 *   never collide even with identical URLs and arguments.
 * - Without a principal (stdio): `user:<auth>:<url>` — the legacy `user:`
 *   prefix is preserved so stdio caching/invalidation is unchanged.
 */
export function userCacheKey(principalId: string | undefined, auth: string, url: string): string {
  return principalId === undefined
    ? `user:${auth}:${url}`
    : `${principalId}:user:${auth}:${url}`;
}

/** App/public cache key: `app:<auth>:<url>`. */
export function appCacheKey(auth: string, url: string): string {
  return `${APP_KEY_PREFIX}${auth}:${url}`;
}

/** True for any user-scoped key (legacy stdio or a principal namespace). */
export function isUserScopedKey(key: string): boolean {
  if (key.startsWith(APP_KEY_PREFIX)) return false;
  return key.startsWith("user:") || key.includes(USER_KEY_MARKER);
}

export class ResponseCache {
  private readonly settings: CacheSettings;
  private readonly now: () => number;
  private readonly store = new Map<string, Entry>();
  private tick = 0;

  constructor(settings: CacheSettings, now: () => number = Date.now) {
    this.settings = settings;
    this.now = now;
  }

  get(cacheClass: CacheClass, key: string): unknown | undefined {
    const entry = this.store.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.store.delete(key);
      return undefined;
    }
    entry.lastUsed = ++this.tick;
    return entry.value;
  }

  set(cacheClass: CacheClass, key: string, value: unknown): void {
    const ttlMs = this.ttlFor(cacheClass);
    if (ttlMs <= 0) return;
    this.store.set(key, { value, expiresAt: this.now() + ttlMs, lastUsed: ++this.tick });
    if (this.store.size > this.settings.maxEntries) {
      this.evictLeastRecentlyUsed();
    }
  }

  clear(): void {
    this.store.clear();
  }

  /**
   * All mutation paths call this so a fresh read follows a write.
   *
   * - With a `principalId`: delete ONLY that principal's namespace.
   * - With no argument (stdio / global invalidation): delete every
   *   user-scoped entry (legacy `user:` keys and all principal namespaces),
   *   leaving `app:` entries intact.
   */
  invalidateUserScoped(principalId?: string): void {
    if (principalId !== undefined) {
      const prefix = `${principalId}${USER_KEY_MARKER}`;
      for (const key of this.store.keys()) {
        if (key.startsWith(prefix)) this.store.delete(key);
      }
      return;
    }
    for (const key of this.store.keys()) {
      if (isUserScopedKey(key)) this.store.delete(key);
    }
  }

  private ttlFor(cacheClass: CacheClass): number {
    switch (cacheClass) {
      case "listing":
        return this.settings.ttlMs.listing;
      case "postDetail":
        return this.settings.ttlMs.postDetail;
      case "subredditInfo":
        return this.settings.ttlMs.subredditInfo;
      case "rules":
        return this.settings.ttlMs.rules;
      case "user":
        return this.settings.ttlMs.user;
      case "none":
        return 0;
    }
  }

  private evictLeastRecentlyUsed(): void {
    let oldestKey: string | undefined;
    let oldestTick = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.store) {
      if (entry.lastUsed < oldestTick) {
        oldestTick = entry.lastUsed;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) this.store.delete(oldestKey);
  }
}
