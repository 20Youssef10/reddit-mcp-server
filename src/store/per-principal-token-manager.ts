/**
 * Stage 6 — per-principal TokenManager selection for the HTTP tool-call path.
 *
 * The stdio entrypoint keeps ONE TokenManager bound to the 0600 auth file.
 * HTTP must never use that shared manager for a user-scoped call: two Bearer
 * tokens issued to two OIDC principals would otherwise hit Reddit with the
 * SAME refresh token, which is exactly the multi-user isolation gap this
 * module closes.
 *
 * On the first user-auth call for a principal we read that principal's v2
 * record from the ENCRYPTED store, build a TokenManager bound to its refresh
 * token, and cache it in a bounded LRU. Reddit refresh-token rotation is
 * written back to the encrypted store via `store.rotate()` — never to the
 * shared 0600 auth file (that callback belongs to stdio only).
 *
 * Missing records, `needsRelink` records and store failures all fail closed
 * with one secret-free AUTH_REQUIRED error carrying a re-link hint. There is
 * deliberately no fallback to the shared/env token.
 */

import type { Principal } from "../auth/principal.js";
import { TokenManager } from "../reddit/auth.js";
import type { FetchLike } from "../reddit/fetch-like.js";
import { RedditError } from "../reddit/errors.js";
import type { AppConfig } from "../config/index.js";
import { Keyring, loadMasterKey } from "./keyring.js";
import { FileTokenStore, type UserTokenStore } from "./token-store.js";

/** Only the public/config fields the provider needs (no secret is logged). */
export type TokenProviderConfig = Pick<
  AppConfig,
  | "clientId"
  | "clientSecret"
  | "userAgent"
  | "authFilePath"
  | "tokenStoreDir"
  | "tokenKey"
  | "tokenKeyFile"
  | "tokenKeyId"
>;

export interface PerPrincipalTokenManagerOptions {
  config: TokenProviderConfig;
  fetchImpl: FetchLike;
  now?: () => number;
  /** Bounded LRU capacity. Defaults to 100 principals. */
  maxEntries?: number;
  /** Test seam: a prebuilt store (also used to assert rotation persistence). */
  store?: UserTokenStore;
  /** Optional lazy store factory; defaults to a FileTokenStore built from config. */
  storeFactory?: () => Promise<UserTokenStore>;
}

/** One generic, secret-free failure for every unusable per-principal link. */
export function reLinkRequired(preface = "Stored authorisation is invalid or could not be verified."): RedditError {
  return new RedditError({
    code: "AUTH_REQUIRED",
    message: `${preface} Re-link required before this principal can call Reddit tools.`,
    hint: "Complete the authenticated Reddit account link flow again for this principal, then retry.",
  });
}

/**
 * Bounded LRU cache of TokenManagers keyed by the server-verified principal id.
 * Cache hits never touch the store; eviction is least-recently-used.
 */
export class PerPrincipalTokenManagerProvider {
  private readonly config: TokenProviderConfig;
  private readonly fetchImpl: FetchLike;
  private readonly now?: () => number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, TokenManager>();
  private readonly injectedStore?: UserTokenStore;
  private readonly storeFactory: () => Promise<UserTokenStore>;
  private storePromise?: Promise<UserTokenStore>;

  constructor(options: PerPrincipalTokenManagerOptions) {
    const max = options.maxEntries ?? 100;
    if (!Number.isInteger(max) || max < 1) {
      throw new Error(`PerPrincipalTokenManagerProvider maxEntries must be a positive integer (got ${max}).`);
    }
    this.config = options.config;
    this.fetchImpl = options.fetchImpl;
    this.now = options.now;
    this.maxEntries = max;
    this.injectedStore = options.store;
    this.storeFactory =
      options.storeFactory ??
      (async () => {
        const key = await loadMasterKey(this.config);
        return new FileTokenStore({
          dir: this.config.tokenStoreDir,
          keyring: new Keyring(key),
          clientId: this.config.clientId,
          clientSecret: this.config.clientSecret,
          userAgent: this.config.userAgent,
          fetchImpl: this.fetchImpl,
          now: this.now,
        });
      });
  }

  get size(): number {
    return this.entries.size;
  }

  has(principalId: string): boolean {
    return this.entries.has(principalId);
  }

  /** Drop one principal's cached manager (used after unlink / scope change). */
  invalidate(principalId: string): boolean {
    return this.entries.delete(principalId);
  }

  clear(): void {
    this.entries.clear();
  }

  /** Resolve the manager for the current request's verified principal. */
  async get(principal?: Principal): Promise<TokenManager> {
    if (principal === undefined || typeof principal.id !== "string" || principal.id.trim().length === 0) {
      throw reLinkRequired("This request has no authenticated principal.");
    }
    const id = principal.id;
    const cached = this.entries.get(id);
    if (cached !== undefined) {
      // Refresh recency (Map preserves insertion order).
      this.entries.delete(id);
      this.entries.set(id, cached);
      return cached;
    }

    const store = await this.getStore();
    let record;
    try {
      record = await store.get(id);
    } catch {
      // Includes ENOENT (no link), tampered records and key/IO failures. All
      // are one generic AUTH_REQUIRED; none may fall through to a shared token.
      throw reLinkRequired();
    }
    if (record.needsRelink) {
      this.entries.delete(id);
      throw reLinkRequired("This principal's Reddit link was invalidated.");
    }
    if (typeof record.refreshToken !== "string" || record.refreshToken.length === 0) {
      throw reLinkRequired();
    }

    const manager = new TokenManager({
      clientId: this.config.clientId,
      clientSecret: this.config.clientSecret,
      userAgent: this.config.userAgent,
      // A record always supplies the refresh token, so the 0600 auth file is
      // never consulted for this manager. The path exists only to satisfy the
      // TokenManager options contract; no stdio file is read or written here.
      refreshToken: record.refreshToken,
      authFilePath: this.config.authFilePath,
      fetchImpl: this.fetchImpl,
      now: this.now,
      onTokenRotated: async (newRefreshToken) => {
        try {
          // Persist rotation to the ENCRYPTED store. Do NOT pass the original
          // updatedAt: repeated rotations within one process must not be
          // rejected as stale by optimistic concurrency.
          await store.rotate(id, newRefreshToken);
        } catch {
          // Fail closed rather than handing out a token whose rotation was
          // lost. The wrapped error carries no path, token or filesystem text.
          throw reLinkRequired("The rotated Reddit authorisation could not be stored.");
        }
      },
    });

    this.entries.set(id, manager);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return manager;
  }

  private getStore(): Promise<UserTokenStore> {
    if (this.injectedStore !== undefined) return Promise.resolve(this.injectedStore);
    this.storePromise ??= this.storeFactory().catch((error: unknown) => {
      // Allow a later retry (e.g. after the key file is fixed).
      this.storePromise = undefined;
      throw error;
    });
    return this.storePromise;
  }
}

/** Default capacity used by the HTTP dependency graph (also the server LRU). */
export const DEFAULT_TOKEN_MANAGER_CACHE_SIZE = 100;
