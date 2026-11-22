/**
 * Branch matrix for tool renderers that the single-shot handler suite misses:
 * byte-budget truncation banners, optional text fragments and URL validation.
 * Uses the same deterministic HTTP replay as the main handler suite.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- generic handler outputs need loose property access */
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logger.js";
import { buildDependencies } from "../../src/server.js";
import { ALL_TOOLS } from "../../src/tools/registry.js";
import type { ToolContext } from "../../src/tools/define.js";
import { createMockHttp, type MockRoute } from "../fixtures/mock-http.js";
import { tokenResponseFixture, userFixture } from "../fixtures/reddit.js";

async function makeContext(routes: MockRoute[], budgetBytes?: number): Promise<ToolContext> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cov-tools-"));
  const mock = createMockHttp([
    { method: "POST", match: "api/v1/access_token", respond: () => ({ status: 200, body: tokenResponseFixture() }) },
    ...routes,
  ]);
  const config = loadConfig(
    {
      REDDIT_CLIENT_ID: "id",
      REDDIT_CLIENT_SECRET: "secret",
      REDDIT_REFRESH_TOKEN: "rt",
      REDDIT_AUTH_FILE: path.join(dir, "auth.json"),
      REDDIT_AUDIT_LOG: path.join(dir, "audit.jsonl"),
      REDDIT_ENABLE_MOD: "true",
    },
    { authFilePath: path.join(dir, "auth.json"), auditLogPath: path.join(dir, "audit.jsonl") },
  );
  if (budgetBytes !== undefined) config.budgets.structuredMaxBytes = budgetBytes;
  return (await buildDependencies({ config, logger: createLogger("silent"), fetchImpl: mock.fetchImpl })).ctx;
}

async function run(name: string, input: Record<string, unknown>, ctx: ToolContext): Promise<{ data: any; text: string }> {
  const spec = ALL_TOOLS.find((tool) => tool.name === name)!;
  const parsed = spec.inputSchema.parse(input);
  return (await spec.handler(parsed, ctx)) as { data: any; text: string };
}

const listing = (children: Array<{ kind: string; data: Record<string, unknown> }>, after: string | null = null) => ({
  kind: "Listing",
  data: { after, children },
});

describe("moderation queue renderer branches", () => {
  const queueItems = [
    {
      kind: "t3",
      data: {
        name: "t3_p1", subreddit: "ml", author: "author1", created_utc: 1, score: 1,
        // Title deliberately absent → "(no title)"; user report → report line.
        user_reports: [["spam", 1]],
      },
    },
    { kind: "t1", data: { name: "t1_c1", subreddit: "ml", author: "author2", created_utc: 2, score: 2 } },
    { kind: "t1", data: { name: "t1_c2", subreddit: "ml", author: "author3", created_utc: 3, score: 3, body: "x".repeat(200) } },
    { kind: "t1", data: { name: "t1_c3", subreddit: "ml", author: "author4", created_utc: 4, score: 4, body: "short body" } },
  ];

  it("renders no-title, missing-body, clipped-body and report fragments", async () => {
    const ctx = await makeContext([
      { method: "GET", match: "/r/ml/about/modqueue", status: 200, body: listing(queueItems) },
    ]);
    const result = await run("reddit_mod_get_queue", { subreddit: "ml" }, ctx);
    expect(result.data.items).toHaveLength(4);
    expect(result.text).toContain("(no title)");
    expect(result.text).toContain("(no body)");
    expect(result.text).toContain("...");
    expect(result.text).toContain('reports: "spam"');
    expect(result.text).toContain("short body");
  });

  it("marks truncation and emits a budget line when the byte cap is exceeded", async () => {
    const ctx = await makeContext(
      [{ method: "GET", match: "/r/ml/about/reports", status: 200, body: listing(queueItems) }],
      10,
    );
    const result = await run("reddit_mod_get_queue", { subreddit: "ml", view: "reports" }, ctx);
    expect(result.data.items).toHaveLength(1);
    expect(result.data.truncated).toBe(true);
    expect(result.data.reason).toBe("byte");
    expect(result.text).toContain("omitted");
  });
});

describe("modmail renderer branches", () => {
  const conversations = {
    c1: { id: "c1", state: "new", lastUpdated: 1, participantCount: 1, objIds: [] },
    c2: { id: "c2", subject: "A subject", state: "new", lastUpdated: 2, participantCount: 1, objIds: [] },
  };

  it("renders a missing subject as '(no subject)'", async () => {
    const ctx = await makeContext([
      { method: "GET", match: "/api/mod/conversations", status: 200, body: { conversations, messages: {} } },
    ]);
    const result = await run("reddit_mod_modmail_list", { subreddit: "ml" }, ctx);
    expect(result.text).toContain("(no subject)");
    expect(result.text).toContain("A subject");
  });

  it("marks truncation and emits a budget line under a tiny byte cap", async () => {
    const ctx = await makeContext(
      [{ method: "GET", match: "/api/mod/conversations", status: 200, body: { conversations, messages: {} } }],
      10,
    );
    const result = await run("reddit_mod_modmail_list", { subreddit: "ml" }, ctx);
    expect(result.data.conversations).toHaveLength(1);
    expect(result.data.truncated).toBe(true);
    expect(result.data.reason).toBe("byte");
    expect(result.text).toContain("omitted");
  });
});

describe("saved-content and search truncation branches", () => {
  it("marks truncation for saved content", async () => {
    const ctx = await makeContext(
      [
        { method: "GET", match: "/api/v1/me", status: 200, body: userFixture({ name: "alice" }) },
        {
          method: "GET",
          match: "/user/alice/saved",
          status: 200,
          body: listing([
            { kind: "t3", data: { id: "s1", name: "t3_s1", subreddit: "ml", author: "a", title: "one", score: 1, created_utc: 1 } },
            { kind: "t3", data: { id: "s2", name: "t3_s2", subreddit: "ml", author: "b", title: "two", score: 2, created_utc: 2 } },
          ]),
        },
      ],
      10,
    );
    const result = await run("reddit_get_my_saved", {}, ctx);
    expect(result.data.truncated).toBe(true);
    expect(result.data.reason).toBe("byte");
    expect(result.text).toContain("omitted");
  });

  it("emits the NSFW omission note and truncation banner for search results", async () => {
    const posts = [
      { id: "p1", name: "t3_p1", subreddit: "ml", title: "one", score: 1, created_utc: 1 },
      { id: "p2", name: "t3_p2", subreddit: "ml", title: "two", score: 2, created_utc: 2 },
      { id: "p3", name: "t3_p3", subreddit: "ml", title: "nsfw", over_18: true, score: 3, created_utc: 3 },
    ].map((data) => ({ kind: "t3", data }));
    const ctx = await makeContext(
      [{ method: "GET", match: "/search", status: 200, body: listing(posts) }],
      10,
    );
    const result = await run("reddit_search_posts", { query: "test" }, ctx);
    expect(result.data.omittedNsfw).toBe(1);
    expect(result.data.truncated).toBe(true);
    expect(result.text).toContain("NSFW");
    expect(result.text).toContain("omitted");
  });
});

describe("user and post detail optional fragments", () => {
  it("omits the verified-human flag but keeps other flags", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/user/mixed/about",
        status: 200,
        body: listing([
          {
            kind: "t2",
            data: {
              name: "mixed", is_mod: true, is_employee: true, verified_human: false,
              link_karma: 1, comment_karma: 2, created_utc: 3,
            },
          },
        ]),
      },
    ]);
    const result = await run("reddit_get_user", { username: "mixed" }, ctx);
    expect(result.text).toContain("moderator");
    expect(result.text).toContain("Reddit staff");
    expect(result.text).not.toContain("verified human");
  });

  it("omits the parenthesised flag list for a plain user", async () => {
    const ctx = await makeContext([
      {
        method: "GET",
        match: "/user/plain/about",
        status: 200,
        body: listing([{ kind: "t2", data: { name: "plain", link_karma: 1, comment_karma: 2, created_utc: 3 } }]),
      },
    ]);
    const result = await run("reddit_get_user", { username: "plain" }, ctx);
    expect(result.text).not.toContain("(");
    expect(result.text).toContain("u/plain");
  });

  it("rejects a syntactically valid but non-Reddit URL with a VALIDATION error", async () => {
    const ctx = await makeContext([]);
    const spec = ALL_TOOLS.find((tool) => tool.name === "reddit_get_post")!;
    const input = spec.inputSchema.parse({ url: "https://evil.example.com/posts/abc123" });
    await expect(spec.handler(input, ctx)).rejects.toMatchObject({ code: "VALIDATION" });
  });
});
