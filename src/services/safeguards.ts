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
 *
 * Durability (H4): history is persisted as 0600 JSON behind an injected
 * storage interface, so caps survive a process restart. A corrupt/unreadable
 * file fails OPEN (caps reset for this process) with a loud callback; a failed
 * or blocked mutation never reaches `record()`, so it never consumes budget.
 */

import {
  readFileSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { expandHome } from "../reddit/auth.js";
import type { SafeguardSettings } from "../config/index.js";
import { RedditError } from "../reddit/errors.js";

export type SafeguardCategory = "post" | "comment" | "message" | "edit";

/** Raw byte store injected by the caller (tests use a deterministic in-memory one). */
export interface SafeguardStorage {
  /** File contents, or undefined when no file exists yet. */
  read(): string | undefined;
  /** Atomically persist the contents (temp file + rename in the file-backed impl). */
  write(contents: string): void;
}

interface SafeguardSnapshot {
  version: 1;
  history: Partial<Record<SafeguardCategory, number[]>>;
  lastMutationAt: number;
}

const CATEGORIES: readonly SafeguardCategory[] = ["post", "comment", "message", "edit"];
const WINDOW_MS = 3_600_000;

/**
 * File-backed store: 0600 permissions, atomic temp+rename writes.
 * Sync APIs keep SafeguardService's check/record seam synchronous.
 */
export function createFileSafeguardStorage(filePath: string): SafeguardStorage {
  const resolved = expandHome(filePath);
  let counter = 0;
  return {
    read(): string | undefined {
      try {
        return readFileSync(resolved, "utf8");
      } catch (cause) {
        if (isNotFound(cause)) return undefined;
        throw cause;
      }
    },
    write(contents: string): void {
      const temp = `${resolved}.tmp-${process.pid}-${counter++}`;
      let committed = false;
      try {
        mkdirSync(path.dirname(resolved), { recursive: true });
        writeFileSync(temp, contents, { encoding: "utf8", mode: 0o600 });
        renameSync(temp, resolved);
        committed = true;
      } finally {
        if (!committed) {
          try {
            unlinkSync(temp);
          } catch {
            /* best-effort cleanup of a failed temp write */
          }
        }
      }
    },
  };
}

function isNotFound(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && (cause as { code?: string }).code === "ENOENT";
}

export class SafeguardService {
  private readonly settings: SafeguardSettings;
  private readonly now: () => number;
  private readonly storage?: SafeguardStorage;
  private readonly onError?: (error: Error) => void;
  private readonly history = new Map<SafeguardCategory, number[]>();
  private lastMutationAt = 0;

  /** True when the durable store could not be read/written; caller logs it. */
  persistenceDegraded = false;

  constructor(
    settings: SafeguardSettings,
    now: () => number = Date.now,
    storage?: SafeguardStorage,
    onError?: (error: Error) => void,
  ) {
    this.settings = settings;
    this.now = now;
    this.storage = storage;
    this.onError = onError;
    if (storage !== undefined) this.load();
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
    const windowStart = now - WINDOW_MS;
    const timestamps = (this.history.get(category) ?? []).filter((t) => t > windowStart);
    if (timestamps.length >= cap) {
      const oldest = timestamps[0] ?? now;
      const retryInMs = oldest + WINDOW_MS - now;
      throw new RedditError({
        code: "RATE_LIMITED",
        message:
          `Write safeguard: hourly cap reached for ${category}s (${cap}/h). ` +
          `The cap resets in ~${Math.max(1, Math.ceil(retryInMs / 60_000))} minute(s).`,
        retryAfterMs: Math.max(retryInMs, 1_000),
      });
    }
  }

  /** Record a successful mutation for future cap checks. Never throws. */
  record(category: SafeguardCategory): void {
    const now = this.now();
    this.lastMutationAt = now;
    const list = this.history.get(category) ?? [];
    list.push(now);
    this.history.set(category, list);
    this.persist();
  }

  private load(): void {
    try {
      const raw = this.storage!.read();
      if (raw === undefined || raw.trim() === "") return;
      const parsed = JSON.parse(raw) as Partial<SafeguardSnapshot>;
      if (parsed.version !== 1 || typeof parsed.history !== "object" || parsed.history === null) {
        throw new Error("invalid version or history");
      }
      if (typeof parsed.lastMutationAt !== "number" || !Number.isFinite(parsed.lastMutationAt)) {
        throw new Error("invalid lastMutationAt");
      }
      const windowStart = this.now() - WINDOW_MS;
      for (const category of CATEGORIES) {
        const values = (parsed.history as Record<string, unknown>)[category];
        if (values === undefined) continue;
        if (!Array.isArray(values) || values.some((t) => typeof t !== "number" || !Number.isFinite(t))) {
          throw new Error("invalid history entry");
        }
        const pruned = (values as number[]).filter((t) => t > windowStart);
        if (pruned.length > 0) this.history.set(category, pruned);
      }
      this.lastMutationAt = parsed.lastMutationAt;
    } catch (cause) {
      // Decision D2: fail OPEN. Reset any partially loaded state, report loudly,
      // and keep serving (caps simply restart empty for this process).
      this.history.clear();
      this.lastMutationAt = 0;
      this.persistenceDegraded = true;
      this.onError?.(toError(cause));
    }
  }

  private persist(): void {
    if (this.storage === undefined) return;
    const snapshot: SafeguardSnapshot = {
      version: 1,
      history: Object.fromEntries(this.history),
      lastMutationAt: this.lastMutationAt,
    };
    try {
      this.storage.write(JSON.stringify(snapshot));
    } catch (cause) {
      // Persistence failures never break a mutation that already succeeded.
      this.persistenceDegraded = true;
      this.onError?.(toError(cause));
    }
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

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}
