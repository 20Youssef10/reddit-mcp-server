import { describe, expect, it, vi } from "vitest";
import { NsfwPolicyService } from "../../src/services/nsfw.js";
import {
  SafeguardService,
  createFileSafeguardStorage,
  type SafeguardStorage,
} from "../../src/services/safeguards.js";
import { ResponseCache } from "../../src/services/cache.js";
import { AuditLogger, type AuditEntry } from "../../src/services/audit.js";
import { loadConfig } from "../../src/config/index.js";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("NSFW policy (FR-10)", () => {
  it("ask (default): listings filter NSFW with an omission note; detail tools gate on allowNsfw", () => {
    const nsfw = new NsfwPolicyService("ask");
    const listing = nsfw.filterListing([
      { id: "a", nsfw: false },
      { id: "b", nsfw: true },
      { id: "c", nsfw: true },
    ]);
    expect(listing.items).toHaveLength(1);
    expect(listing.omittedNsfw).toBe(2);
    expect(nsfw.listingNote(2)).toBe("2 items omitted (NSFW)");

    expect(nsfw.allowsContent(true, undefined)).toBe(false);
    expect(nsfw.allowsContent(true, true)).toBe(true);
    expect(nsfw.allowsContent(false, undefined)).toBe(true);
  });

  it("never: content always withheld, allowNsfw ignored", () => {
    const nsfw = new NsfwPolicyService("never");
    expect(nsfw.allowsContent(true, true)).toBe(false);
    expect(nsfw.filterListing([{ id: "a", nsfw: true }]).omittedNsfw).toBe(1);
  });

  it("always: content included, no omission notes", () => {
    const nsfw = new NsfwPolicyService("always");
    expect(nsfw.allowsContent(true, undefined)).toBe(true);
    expect(nsfw.filterListing([{ id: "a", nsfw: true }]).omittedNsfw).toBe(0);
  });
});

describe("write safeguards (FR-14)", () => {
  function makeService(overrides: Partial<{ now: number }> = {}) {
    let now = overrides.now ?? 1_000_000;
    const service = new SafeguardService(
      loadConfig({}).safeguards,
      () => now,
    );
    return {
      service,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it("enforces the 15s minimum spacing between content-creating actions", () => {
    const { service, advance } = makeService();
    service.check("comment");
    service.record("comment");
    advance(5_000);
    expect(() => service.check("comment")).toThrow(/minimum interval/);
    advance(11_000);
    expect(() => service.check("comment")).not.toThrow();
  });

  it("enforces the posts/hour cap", () => {
    const { service, advance } = makeService();
    for (let i = 0; i < 5; i += 1) {
      service.check("post");
      service.record("post");
      advance(20_000);
    }
    expect(() => service.check("post")).toThrow(/hourly cap reached for posts \(5\/h\)/);
    // other categories unaffected
    expect(() => service.check("comment")).not.toThrow();
  });

  it("enforces the messages/hour cap separately", () => {
    const { service, advance } = makeService();
    for (let i = 0; i < 10; i += 1) {
      service.check("message");
      service.record("message");
      advance(20_000);
    }
    expect(() => service.check("message")).toThrow(/hourly cap reached for messages \(10\/h\)/);
  });

  it("caps roll off after the 1h window", () => {
    const { service, advance } = makeService();
    for (let i = 0; i < 5; i += 1) {
      service.check("post");
      service.record("post");
      advance(20_000);
    }
    expect(() => service.check("post")).toThrow();
    advance(3_600_000);
    expect(() => service.check("post")).not.toThrow();
  });

  describe("durable persistence (H4)", () => {
    function memoryStore(): SafeguardStorage {
      let contents: string | undefined;
      return {
        read: () => contents,
        write: (value) => {
          contents = value;
        },
      };
    }

    it("a new service reading the same file rejects an immediate second post (spacing survives restart)", () => {
      let now = 1_000_000;
      const settings = loadConfig({}).safeguards;
      const store = memoryStore();
      const first = new SafeguardService(settings, () => now, store);
      first.check("post");
      first.record("post");
      now += 5_000;
      const restarted = new SafeguardService(settings, () => now, store);
      expect(() => restarted.check("post")).toThrow(/minimum interval/);
    });

    it("hourly caps survive restart", () => {
      let now = 1_000_000;
      const settings = loadConfig({}).safeguards;
      const store = memoryStore();
      const first = new SafeguardService(settings, () => now, store);
      for (let i = 0; i < 5; i += 1) {
        first.check("post");
        first.record("post");
        now += 20_000;
      }
      const restarted = new SafeguardService(settings, () => now, store);
      expect(() => restarted.check("post")).toThrow(/hourly cap reached for posts \(5\/h\)/);
      expect(() => restarted.check("comment")).not.toThrow();
    });

    it("prunes entries older than one hour on load", () => {
      let now = 1_000_000;
      const settings = loadConfig({}).safeguards;
      const store = memoryStore();
      const first = new SafeguardService(settings, () => now, store);
      first.record("post");
      now += 3_600_001;
      const restarted = new SafeguardService(settings, () => now, store);
      expect(() => restarted.check("post")).not.toThrow();
    });

    it("corrupt file fails open with one loud error and keeps serving", () => {
      const settings = loadConfig({}).safeguards;
      const store = memoryStore();
      store.write("{ this is not json");
      const onError = vi.fn();
      const service = new SafeguardService(settings, () => 1_000_000, store, onError);
      expect(service.persistenceDegraded).toBe(true);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(() => service.check("post")).not.toThrow();
    });

    it("a failed persist never breaks an otherwise successful mutation", () => {
      const settings = loadConfig({}).safeguards;
      const store: SafeguardStorage = {
        read: () => undefined,
        write: () => {
          throw new Error("disk full");
        },
      };
      const onError = vi.fn();
      const service = new SafeguardService(settings, () => 1_000_000, store, onError);
      expect(() => service.record("post")).not.toThrow();
      expect(service.persistenceDegraded).toBe(true);
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it("file-backed store writes 0600 JSON with no secrets", () => {
      const dir = mkdtempSync(path.join(tmpdir(), "safeguard-file-"));
      try {
        const file = path.join(dir, "safeguards.json");
        const store = createFileSafeguardStorage(file);
        const service = new SafeguardService(loadConfig({}).safeguards, () => 1_000_000, store);
        service.record("post");
        expect(statSync(file).mode & 0o777).toBe(0o600);
        const contents = readFileSync(file, "utf8");
        expect(contents).toContain("lastMutationAt");
        expect(contents.toLowerCase()).not.toContain("token");
        expect(contents.toLowerCase()).not.toContain("secret");
        expect(contents.toLowerCase()).not.toContain("password");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("response cache (FR-15)", () => {
  const settings = loadConfig({}).cache;

  it("returns cached GET payloads within the class TTL", () => {
    let now = 0;
    const cache = new ResponseCache(settings, () => now);
    cache.set("listing", "app:https://x/y", { hello: 1 });
    now = 20_000;
    expect(cache.get("listing", "app:https://x/y")).toEqual({ hello: 1 });
    now = 40_000; // past the 30s listing TTL
    expect(cache.get("listing", "app:https://x/y")).toBeUndefined();
  });

  it("never shares entries across auth modes (cross-user bleed control)", () => {
    const cache = new ResponseCache(settings, () => 0);
    cache.set("listing", "user:https://x/saved", { private: true });
    expect(cache.get("listing", "app:https://x/saved")).toBeUndefined();
  });

  it("invalidateUserScoped drops only user: keys and leaves app: keys intact (H1)", () => {
    const cache = new ResponseCache(settings, () => 0);
    cache.set("listing", "user:https://x/subreddits/mine/subscriber", { stale: true });
    cache.set("listing", "app:https://x/r/test/hot", { fresh: true });
    expect(cache.get("listing", "user:https://x/subreddits/mine/subscriber")).toBeDefined();
    cache.invalidateUserScoped();
    expect(cache.get("listing", "user:https://x/subreddits/mine/subscriber")).toBeUndefined();
    expect(cache.get("listing", "app:https://x/r/test/hot")).toEqual({ fresh: true });
  });

  it("evicts LRU beyond maxEntries", () => {
    const cache = new ResponseCache({ ...settings, maxEntries: 3 }, () => 0);
    cache.set("listing", "k1", 1);
    cache.set("listing", "k2", 2);
    cache.set("listing", "k3", 3);
    cache.get("listing", "k1"); // k1 now most recently used
    cache.set("listing", "k4", 4); // evicts k2
    expect(cache.get("listing", "k2")).toBeUndefined();
    expect(cache.get("listing", "k1")).toBe(1);
  });

  it("class TTLs follow the plan (listings 30s, detail 10s, subreddit 5min, rules 1h)", () => {
    let now = 0;
    const cache = new ResponseCache(settings, () => now);
    cache.set("postDetail", "p", 1);
    now = 11_000;
    expect(cache.get("postDetail", "p")).toBeUndefined();

    now = 0;
    cache.set("rules", "r", 1);
    now = 3_599_000;
    expect(cache.get("rules", "r")).toBe(1);
    now = 3_601_000;
    expect(cache.get("rules", "r")).toBeUndefined();
  });
});

describe("audit log (FR-17)", () => {
  it("appends JSONL entries with who/what/when/outcome", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "audit-test-"));
    const file = path.join(dir, "audit.jsonl");
    try {
      const audit = new AuditLogger(file, true);
      await audit.record({
        timestamp: "2026-11-22T00:00:00.000Z",
        tool: "reddit_submit_post",
        user: "researcher_42",
        arguments: { subreddit: "test", title: "hello" },
        outcome: "success",
        detail: "t3_abc",
      });
      await audit.record({
        timestamp: "2026-11-22T00:00:01.000Z",
        tool: "reddit_vote",
        user: "researcher_42",
        arguments: { thing_id: "t3_abc", direction: "up", confirm: true },
        outcome: "error",
        errorCode: "RATE_LIMITED",
      });
      const lines = readFileSync(file, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      const first = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(first.tool).toBe("reddit_submit_post");
      expect(first.outcome).toBe("success");
      const second = JSON.parse(lines[1]!) as Record<string, unknown>;
      expect(second.errorCode).toBe("RATE_LIMITED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports every append failure without disabling itself (fail-open, observable — H3)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "audit-fail-"));
    try {
      const blocker = path.join(dir, "blocker");
      await fsp.writeFile(blocker, "i am a file, not a directory", "utf8");
      const failures: Array<{ error: Error; entry: AuditEntry }> = [];
      const audit = new AuditLogger(path.join(blocker, "audit.jsonl"), true, (error, entry) => {
        failures.push({ error, entry });
      });
      const entry: AuditEntry = {
        timestamp: "now",
        tool: "t",
        user: "u",
        arguments: {},
        outcome: "success",
      };
      await expect(audit.record(entry)).resolves.toBe(false);
      await expect(audit.record(entry)).resolves.toBe(false);
      // Still enabled: the second mutation's append was attempted too.
      expect(failures).toHaveLength(2);
      expect(failures[0]!.entry).toBe(entry);
      expect(failures[0]!.error).toBeInstanceOf(Error);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns true on a successful append", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "audit-ok-"));
    try {
      const audit = new AuditLogger(path.join(dir, "audit.jsonl"), true);
      await expect(
        audit.record({ timestamp: "now", tool: "t", user: "u", arguments: {}, outcome: "success" }),
      ).resolves.toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
