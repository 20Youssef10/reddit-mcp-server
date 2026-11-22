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
 *
 * Stage 6 (multi-user): history and `lastMutationAt` are keyed by principalId.
 * Anonymous stdio calls use a single `"default"` key, byte-for-byte the same
 * as pre-Stage-6. The in-process mutation mutex (`util/mutation-lock.ts`) is
 * unchanged and still serialises check -> handler -> record. In addition, a
 * short-lived advisory O_EXCL lock file (with stale detection + bounded retry)
 * wraps the snapshot read-modify-write so two processes sharing the snapshot
 * file cannot race. Lock failure FAILS OPEN with a loud callback; the snapshot
 * contains no secrets (only category name, principal key and timestamps).
 */

import {
  closeSync,
  openSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  writeSync,
  renameSync,
  unlinkSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { expandHome } from "../reddit/auth.js";
import type { SafeguardSettings } from "../config/index.js";
import { RedditError } from "../reddit/errors.js";
import { getPrincipal } from "../util/request-context.js";

export type SafeguardCategory = "post" | "comment" | "message" | "edit";

/** Anonymous / stdio principal key. Keeps single-account behaviour intact. */
export const DEFAULT_PRINCIPAL_KEY = "default";

/** Resolve from an explicit id, else the request context, else the default key. */
function resolvePrincipalKey(principalId?: string): string {
  return principalId ?? getPrincipal()?.id ?? DEFAULT_PRINCIPAL_KEY;
}

/**
 * Raw byte store injected by the caller (tests use a deterministic in-memory one).
 */
export interface SafeguardStorage {
  /** File contents, or undefined when no file exists yet. */
  read(): string | undefined;
  /** Atomically persist the contents (temp file + rename in the file-backed impl). */
  write(contents: string): void;
  /**
   * Optional advisory cross-process lock around a read-modify-write.
   * Returns false (and does NOT run `fn`) when the lock could not be acquired
   * after bounded retries — the caller fails open. In-memory test stores omit
   * this and run `fn` directly.
   */
  withLock?(fn: () => void): boolean;
}

interface PrincipalState {
  history: Map<SafeguardCategory, number[]>;
  lastMutationAt: number;
}

interface SnapshotPrincipal {
  history: Partial<Record<SafeguardCategory, number[]>>;
  lastMutationAt: number;
}

/**
 * v2 adds per-principal namespacing while keeping the top-level `history` /
 * `lastMutationAt` shape for the anonymous (default) principal, so existing
 * readers/tests of the single-account snapshot stay byte-compatible. v1 is
 * migrated into that same default key.
 */
interface SafeguardSnapshot {
  version: 2;
  history: Partial<Record<SafeguardCategory, number[]>>;
  lastMutationAt: number;
  principals: Record<string, SnapshotPrincipal>;
}

interface LegacySnapshot {
  version: 1;
  history?: Partial<Record<SafeguardCategory, number[]>>;
  lastMutationAt?: number;
}

const CATEGORIES: readonly SafeguardCategory[] = ["post", "comment", "message", "edit"];
const WINDOW_MS = 3_600_000;

const LOCK_MAX_ATTEMPTS = 12;
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 3;

function isNotFound(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && (cause as { code?: string }).code === "ENOENT";
}

function isAlreadyExists(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && (cause as { code?: string }).code === "EEXIST";
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function sleepSync(ms: number): void {
  try {
    // Node exposes SharedArrayBuffer + Atomics.wait; a bounded, tiny pause
    // avoids a busy spin while another process holds the (very short) lock.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* no Atomics.wait available: the bounded retry loop still terminates */
  }
}

interface AdvisoryLock {
  release(): void;
}

/** Bounded O_EXCL lock acquisition with stale-lock detection. Never blocks indefinitely. */
function acquireAdvisoryLock(lockPath: string, onFailure: (error: Error) => void): AdvisoryLock | undefined {
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx", 0o600); // O_WRONLY | O_CREAT | O_EXCL
      try {
        writeSync(fd, `${process.pid}:${Date.now()}`);
      } finally {
        closeSync(fd);
      }
      return {
        release: () => {
          try {
            unlinkSync(lockPath);
          } catch {
            /* best-effort cleanup */
          }
        },
      };
    } catch (cause) {
      if (!isAlreadyExists(cause)) {
        onFailure(toError(cause));
        return undefined;
      }
      // Detect and clear a stale lock using REAL wall-clock time (the service
      // clock is injected/faked in tests and must not drive OS file mtimes).
      try {
        const stat = statSync(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          try {
            unlinkSync(lockPath);
          } catch {
            /* lost the unlink race; retry */
          }
          continue;
        }
      } catch {
        /* lock vanished between attempts; retry immediately */
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
  onFailure(new Error(`Advisory safeguard lock unavailable after ${LOCK_MAX_ATTEMPTS} attempts (${lockPath}).`));
  return undefined;
}

/**
 * File-backed store: 0600 permissions, atomic temp+rename writes, and an
 * advisory cross-process lock around the snapshot read-modify-write.
 * Sync APIs keep SafeguardService's check/record seam synchronous.
 */
export function createFileSafeguardStorage(
  filePath: string,
  onLockFailure?: (error: Error) => void,
): SafeguardStorage {
  const resolved = expandHome(filePath);
  const lockPath = `${resolved}.lock`;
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
    withLock(fn: () => void): boolean {
      const lock = acquireAdvisoryLock(
        lockPath,
        (error) => onLockFailure?.(error),
      );
      if (lock === undefined) return false; // fail-open: skip persistence
      try {
        fn();
        return true;
      } finally {
        lock.release();
      }
    },
  };
}

/** Strict decode used on load. Throws on corrupt/invalid data (caller fails open). */
function decodeSnapshot(raw: string | undefined, now: () => number): Map<string, PrincipalState> {
  const result = new Map<string, PrincipalState>();
  if (raw === undefined || raw.trim() === "") return result;
  const parsed = JSON.parse(raw) as Partial<SafeguardSnapshot> & Partial<LegacySnapshot>;
  if (parsed.version === 1 || parsed.version === 2) {
    // Top-level history/lastMutationAt always belong to the default principal.
    if (parsed.history !== undefined && (typeof parsed.history !== "object" || parsed.history === null)) {
      throw new Error("invalid legacy history");
    }
    if (parsed.lastMutationAt !== undefined &&
        (typeof parsed.lastMutationAt !== "number" || !Number.isFinite(parsed.lastMutationAt))) {
      throw new Error("invalid lastMutationAt");
    }
    result.set(DEFAULT_PRINCIPAL_KEY, decodePrincipal(
      { history: parsed.history ?? {}, lastMutationAt: parsed.lastMutationAt ?? 0 },
      now,
    ));
    if (parsed.version === 2) {
      const principals = (parsed as SafeguardSnapshot).principals;
      if (typeof principals !== "object" || principals === null) throw new Error("invalid principals");
      for (const [key, value] of Object.entries(principals)) {
        if (typeof value !== "object" || value === null) throw new Error("invalid principal entry");
        result.set(key, decodePrincipal(value as SnapshotPrincipal, now));
      }
    }
    return result;
  }
  throw new Error("invalid version");
}

function decodePrincipal(raw: SnapshotPrincipal, now: () => number): PrincipalState {
  if (typeof raw.history !== "object" || raw.history === null) throw new Error("invalid history");
  if (typeof raw.lastMutationAt !== "number" || !Number.isFinite(raw.lastMutationAt)) {
    throw new Error("invalid lastMutationAt");
  }
  const windowStart = now() - WINDOW_MS;
  const history = new Map<SafeguardCategory, number[]>();
  for (const category of CATEGORIES) {
    const values = (raw.history as Record<string, unknown>)[category];
    if (values === undefined) continue;
    if (!Array.isArray(values) || values.some((t) => typeof t !== "number" || !Number.isFinite(t))) {
      throw new Error("invalid history entry");
    }
    const pruned = (values as number[]).filter((t) => t > windowStart);
    if (pruned.length > 0) history.set(category, pruned);
  }
  return { history, lastMutationAt: raw.lastMutationAt };
}

function unionState(target: PrincipalState, incoming: PrincipalState): void {
  for (const category of CATEGORIES) {
    const existing = target.history.get(category) ?? [];
    const added = incoming.history.get(category) ?? [];
    const merged = [...new Set([...existing, ...added])].sort((a, b) => a - b);
    if (merged.length > 0) target.history.set(category, merged);
  }
  target.lastMutationAt = Math.max(target.lastMutationAt, incoming.lastMutationAt);
}

/** Lenient re-read for the lock-protected read-modify-write. Corrupt -> empty. */
function mergeSnapshot(raw: string | undefined, inMemory: Map<string, PrincipalState>): string {
  let stored: Map<string, PrincipalState>;
  try {
    stored = decodeSnapshot(raw, () => 0); // do not prune: keep all stored timestamps when merging
  } catch {
    stored = new Map<string, PrincipalState>();
  }
  const merged = new Map<string, PrincipalState>();
  for (const [key, state] of stored) {
    merged.set(key, { history: new Map(state.history), lastMutationAt: state.lastMutationAt });
  }
  for (const [key, state] of inMemory) {
    const target = merged.get(key) ?? { history: new Map(), lastMutationAt: 0 };
    unionState(target, state);
    merged.set(key, target);
  }
  const def = merged.get(DEFAULT_PRINCIPAL_KEY) ?? { history: new Map(), lastMutationAt: 0 };
  const principals: Record<string, SnapshotPrincipal> = {};
  for (const [key, state] of merged) {
    if (key === DEFAULT_PRINCIPAL_KEY) continue;
    principals[key] = { history: Object.fromEntries(state.history), lastMutationAt: state.lastMutationAt };
  }
  // Only category names, principal keys and numeric timestamps — no secrets.
  return JSON.stringify({
    version: 2,
    history: Object.fromEntries(def.history),
    lastMutationAt: def.lastMutationAt,
    principals,
  });
}

const EMPTY_STATE: PrincipalState = { history: new Map(), lastMutationAt: 0 };

export class SafeguardService {
  private readonly settings: SafeguardSettings;
  private readonly now: () => number;
  private readonly storage?: SafeguardStorage;
  private readonly onError?: (error: Error) => void;
  private readonly principals = new Map<string, PrincipalState>();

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

  private stateFor(key: string, create: boolean): PrincipalState {
    let state = this.principals.get(key);
    if (state === undefined && create) {
      state = { history: new Map(), lastMutationAt: 0 };
      this.principals.set(key, state);
    }
    return state ?? EMPTY_STATE;
  }

  /**
   * Throws a RATE_LIMITED RedditError when the action would exceed its cap
   * or violate the minimum spacing, for the resolved principal.
   */
  check(category: SafeguardCategory, principalId?: string): void {
    const key = resolvePrincipalKey(principalId);
    const state = this.stateFor(key, false);
    const now = this.now();
    if (state.lastMutationAt > 0) {
      const since = now - state.lastMutationAt;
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
    const timestamps = (state.history.get(category) ?? []).filter((t) => t > windowStart);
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

  /** Record a successful mutation for the resolved principal. Never throws. */
  record(category: SafeguardCategory, principalId?: string): void {
    const key = resolvePrincipalKey(principalId);
    const now = this.now();
    const state = this.stateFor(key, true);
    state.lastMutationAt = now;
    const list = state.history.get(category) ?? [];
    list.push(now);
    state.history.set(category, list);
    this.persist();
  }

  private load(): void {
    try {
      const decoded = decodeSnapshot(this.storage!.read(), this.now);
      this.principals.clear();
      for (const [key, state] of decoded) this.principals.set(key, state);
    } catch (cause) {
      // Decision D2: fail OPEN. Reset any partially loaded state, report loudly,
      // and keep serving (caps simply restart empty for this process).
      this.principals.clear();
      this.persistenceDegraded = true;
      this.onError?.(toError(cause));
    }
  }

  private persist(): void {
    if (this.storage === undefined) return;
    const writeMerged = (): void => {
      const merged = mergeSnapshot(this.storage!.read(), this.principals);
      this.storage!.write(merged);
    };
    try {
      if (this.storage.withLock !== undefined) {
        if (!this.storage.withLock(writeMerged)) {
          // Lock failure already logged loudly by the storage's callback.
          this.persistenceDegraded = true;
        }
      } else {
        writeMerged();
      }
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
