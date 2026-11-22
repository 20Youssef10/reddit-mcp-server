/**
 * Security hardening regressions (F-06 path injection, F-07 audit perms).
 */

import { describe, expect, it } from "vitest";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { modModmailReplyTool } from "../../src/tools/moderation/mod-modmail-reply.js";
import { AuditLogger, type AuditEntry } from "../../src/services/audit.js";

describe("F-06: modmail conversation id is path-safe", () => {
  const schema = modModmailReplyTool.inputSchema;

  it("rejects ids containing path traversal / separators", () => {
    for (const conversation_id of [
      "../secret",
      "abc/../../def",
      "..",
      "a b",
      "a?b",
      "a#b",
      "a%2Fb",
      "a\\b",
      "",
    ]) {
      const parsed = schema.safeParse({ conversation_id, body: "hello" });
      expect(parsed.success, `must reject ${JSON.stringify(conversation_id)}`).toBe(false);
    }
  });

  it("accepts a normal alphanumeric conversation id", () => {
    expect(schema.safeParse({ conversation_id: "abc123XYZ", body: "hello" }).success).toBe(true);
  });
});

describe("F-07: audit log file permissions", () => {
  const entry: AuditEntry = {
    timestamp: "2026-11-22T00:00:00.000Z",
    tool: "reddit_submit_post",
    user: "u",
    arguments: {},
    outcome: "success",
  };

  it("creates a missing parent directory with 0700 and the file with 0600", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "audit-perm-"));
    try {
      const nested = path.join(dir, "private");
      const file = path.join(nested, "audit.jsonl");
      await expect(new AuditLogger(file, true).record(entry)).resolves.toBe(true);
      expect(statSync(nested).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("repairs an existing file with looser permissions on every open", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "audit-loose-"));
    try {
      const file = path.join(dir, "audit.jsonl");
      writeFileSync(file, "old\n", { encoding: "utf8" });
      chmodSync(file, 0o644);
      const audit = new AuditLogger(file, true);
      await expect(audit.record(entry)).resolves.toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      // Second append re-checks and re-applies 0600.
      chmodSync(file, 0o666);
      await expect(audit.record(entry)).resolves.toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to follow a symlink and fails open with one loud error", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "audit-link-"));
    try {
      const target = path.join(dir, "target.jsonl");
      const link = path.join(dir, "audit.jsonl");
      writeFileSync(target, "keep\n", { encoding: "utf8" });
      chmodSync(target, 0o600);
      symlinkSync(target, link);
      let failures = 0;
      const audit = new AuditLogger(link, true, () => {
        failures += 1;
      });
      await expect(audit.record(entry)).resolves.toBe(false);
      await expect(audit.record(entry)).resolves.toBe(false);
      expect(failures).toBe(2); // one ERROR per failed append, never disabled
      expect(readFileSync(target, "utf8")).toBe("keep\n"); // no write through link
      expect(audit).toBeInstanceOf(AuditLogger); // fail-open: still usable
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
