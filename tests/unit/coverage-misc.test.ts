/**
 * Small branch gaps across audit, validation, the redacting log sink and the
 * encrypted token stores. Each case asserts a real outcome (typed error,
 * redacted output, persisted metadata), not an implementation detail.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- pino symbol access and intentionally malformed payloads */
import { promises as fs } from "node:fs";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { Writable } from "node:stream";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createLogger } from "../../src/logger.js";
import { principalFromClaims, principalHash } from "../../src/auth/principal.js";
import { AuditLogger, auditAttribution, type AuditEntry } from "../../src/services/audit.js";
import {
  SubredditTargetSchema,
  parseRedditPostUrl,
} from "../../src/util/validation.js";
import {
  Keyring,
  decrypt,
  encrypt,
  loadMasterKey,
  rotateKey,
  type EncryptedEnvelope,
  type MasterKey,
} from "../../src/store/keyring.js";
import {
  FileTokenStore,
  migrateV1Record,
  principalFileId,
} from "../../src/store/token-store.js";

const KEY: MasterKey = { kid: "k1", key: Buffer.alloc(32, 4) };
let dir: string;

afterEach(() => {
  vi.restoreAllMocks();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("audit attribution and fail-open writes", () => {
  const entry: AuditEntry = {
    timestamp: "2026-01-01T00:00:00.000Z",
    tool: "reddit_vote",
    user: undefined,
    arguments: {},
    outcome: "success",
  };

  it("emits the principal hash only when an issuer is present", () => {
    const principal = principalFromClaims({ issuer: "https://issuer.example", subject: "subject" });
    expect(auditAttribution({ ...principal, issuer: "" })).toEqual({ principal: principalHash(principal.id) });
    expect(auditAttribution(principal)).toEqual({
      principal: principalHash(principal.id),
      issuer: "https://issuer.example",
    });
    expect(auditAttribution(undefined)).toEqual({});
  });

  it("skips file I/O entirely when the audit log is disabled", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-audit-"));
    const target = path.join(dir, "audit.jsonl");
    const onFailure = vi.fn();
    const logger = new AuditLogger(target, false, onFailure);
    expect(await logger.record(entry)).toBe(true);
    expect(onFailure).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });

  it("normalises non-Error write failures before invoking the failure hook", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-audit-fail-"));
    const onFailure = vi.fn();
    vi.spyOn(fs, "mkdir").mockRejectedValueOnce("disk gone");
    const logger = new AuditLogger(path.join(dir, "audit.jsonl"), true, onFailure);
    expect(await logger.record(entry)).toBe(false);
    expect(onFailure).toHaveBeenCalledTimes(1);
    const [error, failedEntry] = onFailure.mock.calls[0]!;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("disk gone");
    expect(failedEntry).toEqual(entry);
  });
});

describe("validation boundary forms", () => {
  it("accepts aliases in both single and multi-subreddit targets", () => {
    expect(SubredditTargetSchema.parse("all")).toBe("all");
    expect(SubredditTargetSchema.parse("r/ml+all")).toBe("ml+all");
    expect(SubredditTargetSchema.parse("u/author/m/mylist")).toBe("u/author/m/mylist");
    expect(SubredditTargetSchema.safeParse("ml+!bad").success).toBe(false);
  });

  it("rejects non-HTTP(S) URLs and malformed Reddit permalinks", () => {
    expect(parseRedditPostUrl("ftp://www.reddit.com/r/ml/comments/abc123/")).toBeNull();
    expect(parseRedditPostUrl("https://redd.it/BAD!")).toBeNull();
    expect(parseRedditPostUrl("https://reddit.com/r/ml/comments")).toBeNull();
    expect(parseRedditPostUrl("https://reddit.com/r/ml/comments/BAD!/")).toBeNull();
    expect(parseRedditPostUrl("http://reddit.com/comments/abc123/")).toEqual({
      postId: "abc123",
      subreddit: undefined,
    });
  });
});

describe("redacting sink boundaries", () => {
  const sinkOf = (logger: unknown): Writable => (logger as any)[pino.symbols.streamSym] as Writable;

  it("redacts both string and Buffer chunks written to the sink", async () => {
    let output = "";
    const inner = new Writable({
      write(chunk, _encoding, callback) {
        output += chunk.toString("utf8");
        callback();
      },
    });
    const sink = sinkOf(createLogger("info", inner, { secrets: ["literal-secret"] }));
    const write = (chunk: string | Buffer) =>
      new Promise<void>((resolve, reject) => {
        (sink as any)._write(chunk, "utf8", (error?: Error | null) => (error ? reject(error) : resolve()));
      });

    await write("token=abc literal-secret");
    await write(Buffer.from("refresh_token=xyz"));
    expect(output).not.toContain("abc");
    expect(output).not.toContain("literal-secret");
    expect(output).not.toContain("xyz");
    expect(output).toContain("[REDACTED]");
  });

  it("passes Error and non-Error write failures to the stream callback", async () => {
    for (const thrown of [new Error("boom"), "plain failure"]) {
      const inner = new Writable({
        write() {
          throw thrown;
        },
      });
      const sink = sinkOf(createLogger("info", inner));
      const failure = await new Promise<unknown>((resolve) => {
        (sink as any)._write("hello", "utf8", (error?: unknown) => resolve(error));
      });
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe(thrown instanceof Error ? "boom" : "plain failure");
    }
  });

  it("forwards fatal-level sync flushes only when the wrapped stream implements flushSync", () => {
    const plain = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    expect(() => createLogger("info", plain).fatal("plain flush")).not.toThrow();

    const flushSync = vi.fn();
    const flushable = Object.assign(new Writable({ write(_chunk, _encoding, callback) { callback(); } }), {
      flushSync,
    });
    createLogger("info", flushable).fatal("flush requested");
    expect(flushSync).toHaveBeenCalledTimes(1);
  });
});

describe("keyring and token-store failure branches", () => {
  it("rejects malformed keys, AAD and plaintexts", async () => {
    await expect(loadMasterKey({ tokenKey: "!!!" })).rejects.toThrow(/32 bytes/);
    expect(() => encrypt("secret", "", KEY)).toThrow();
    expect(() => encrypt(42 as unknown as string, "aad", KEY)).toThrow();

    const envelope = encrypt("secret", "issuer|subject", KEY);
    const malformed: EncryptedEnvelope = { ...envelope, nonce: Buffer.alloc(12, 1).toString("base64") };
    expect(() => decrypt(malformed, "issuer|subject", KEY)).toThrow();
    expect(() => decrypt({ ...envelope, nonce: "!!!" }, "issuer|subject", KEY)).toThrow();
  });

  it("enforces keyring shape and dual-read rotation", () => {
    expect(() => new Keyring({ kid: "short", key: Buffer.alloc(16, 1) })).toThrow(/Invalid master key/);
    const ring = new Keyring(KEY, [{ kid: "old", key: Buffer.alloc(32, 2) }]);
    expect(ring.find(KEY.kid)).toEqual(KEY);
    expect(ring.find("old")?.kid).toBe("old");
    expect(ring.find("missing")).toBeUndefined();

    const next: MasterKey = { kid: "k2", key: Buffer.alloc(32, 3) };
    expect(rotateKey(ring, next).active.kid).toBe("k2");
    expect(rotateKey(KEY, next).active.kid).toBe("k2");
  });

  it("validates store construction and rejects missing records and empty rotations", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-store-"));
    expect(() => new FileTokenStore({ dir } as any)).toThrow(/keyring is required/);
    expect(() => new FileTokenStore({ keyring: new Keyring(KEY), dir: "" })).toThrow(/directory is required/);
    expect(() => principalFileId("")).toThrow();

    const store = new FileTokenStore({ dir, keyring: new Keyring(KEY) });
    await expect(store.get("issuer|missing")).rejects.toThrow();
    await expect(store.rotate("issuer|missing", "")).rejects.toThrow(/rotated refresh token/);
    expect(await store.list()).toEqual([]);

    const next: MasterKey = { kid: "k2", key: Buffer.alloc(32, 3) };
    store.rotateKey(KEY);
    store.rotateKey(new Keyring(next));
    expect(store.keyring.active.kid).toBe("k2");
  });

  it("validates v1 migration inputs and tolerates an already-moved source file", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cov-migrate-"));
    const v1 = {
      version: 1 as const,
      refreshToken: "rt-v1",
      username: "alice",
      scope: "identity read",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await expect(migrateV1Record(v1, "")).rejects.toThrow(/--principal/);
    await expect(migrateV1Record({ ...v1, refreshToken: "" }, "p")).rejects.toThrow(/refresh token/);
    await expect(migrateV1Record(v1, "p", { keyring: new Keyring(KEY), removeSource: true })).rejects.toThrow(
      /remove-source/,
    );

    // A FileTokenStore counts as a keyring source for migration.
    const store = new FileTokenStore({ dir, keyring: new Keyring(KEY) });
    const migrated = await migrateV1Record(v1, "p", {
      store,
      removeSource: true,
      sourcePath: path.join(dir, "already-gone.json"),
      now: () => 1_800_000_000_000,
    });
    expect(migrated.principalId).toBe("p");
    expect(migrated.record.redditUsername).toBe("alice");
    expect(migrated.sourceRemoved).toBe(false);
    expect(migrated.sourceRenamedTo).toBeUndefined();
  });
});
