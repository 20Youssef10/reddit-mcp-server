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

  /** All mutation paths call this so a fresh read follows a write. */
  invalidateUserScoped(): void {
    for (const key of this.store.keys()) {
      if (key.startsWith("user:")) this.store.delete(key);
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
