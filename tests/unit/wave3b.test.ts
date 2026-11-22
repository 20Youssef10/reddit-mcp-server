/**
 * Wave 3b unit coverage: output-schema fidelity + single envelope seam (P1-7),
 * cache hint classes (P1-8), standardized budget metadata (P1-10), status
 * snapshot (P2-12) and untrusted-field derivation (P2-13).
 */

import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import {
  defineTool,
  annotationsFor,
  cacheHintFor,
  makeToolEnvelope,
  type ToolContext,
} from "../../src/tools/define.js";
import { registerTools, availabilitySnapshot, ALL_TOOLS } from "../../src/tools/registry.js";
import {
  OutputBudgetSchema,
  outputBudget,
  renderBudgetLine,
  untrustedFieldsFromSchema,
  PostSummarySchema,
  PostDetailSchema,
  CommentViewSchema,
  MessageViewSchema,
  ModQueueItemSchema,
  ModLogViewSchema,
  BannedUserViewSchema,
  FlairOptionViewSchema,
} from "../../src/tools/views.js";
import { statusSnapshot } from "../../src/resources/status.js";
import { APP_VERSION, type BudgetSettings } from "../../src/config/index.js";

const availability = {
  profile: "full" as const,
  gates: { write: false, interactions: false, messages: false, mod: false },
  userAuthAvailable: false,
};

// ---------------------------------------------------------------------------
// P1-7
// ---------------------------------------------------------------------------

describe("P1-7: outputSchema fidelity + single envelope constructor", () => {
  it("a handler result that drifts from outputSchema becomes a VALIDATION error with no structuredContent", async () => {
    const spec = defineTool({
      name: "reddit_drift_probe",
      title: "Drift probe",
      description: "A probe tool whose handler deliberately returns malformed data to exercise output validation.",
      domain: "read",
      requiresUserAuth: false,
      requiredScopes: [],
      profile: "minimal",
      annotations: annotationsFor("read"),
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean(), count: z.number() }),
      mutating: false,
      handler: async () => ({ data: { ok: "not-a-boolean", count: 1 } as never, text: "unreachable" }),
    });
    const ctx = {
      safeguards: { check: vi.fn(), record: vi.fn() },
      logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
      requestScope: { requiredScopes: [] as string[] },
    } as unknown as ToolContext;
    const server = new McpServer({ name: "t", version: "1" });
    const [registered] = registerTools(server, [spec], ctx, availability);
    const result = (await registered!.handler({} as never, {} as never)) as {
      isError?: boolean;
      structuredContent?: unknown;
      resultType?: string;
      _meta?: Record<string, Record<string, unknown>>;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.resultType).toBe("complete");
    expect(result._meta?.["reddit.error"]?.code).toBe("VALIDATION");
    expect(result.content[0]!.text).toContain("contract drift");
    expect(ctx.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "reddit_drift_probe" }),
      "tool output failed its declared schema (contract drift)",
    );
  });

  it("valid handler data is parsed before emission (fidelity: enriched with standardized fields survives)", async () => {
    const spec = defineTool({
      name: "reddit_fidelity_probe",
      title: "Fidelity probe",
      description: "A probe tool used to verify the advertised schema is the one the success path parses.",
      domain: "read",
      requiresUserAuth: false,
      requiredScopes: [],
      profile: "minimal",
      annotations: annotationsFor("read"),
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      mutating: false,
      handler: async () => ({ data: { ok: true }, text: "hello" }),
    });
    const ctx = {
      safeguards: { check: vi.fn(), record: vi.fn() },
      logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
      requestScope: { requiredScopes: [] as string[] },
    } as unknown as ToolContext;
    const server = new McpServer({ name: "t", version: "1" });
    const [registered] = registerTools(server, [spec], ctx, availability);
    const result = (await registered!.handler({} as never, {} as never)) as {
      isError?: boolean;
      structuredContent?: unknown;
      _meta?: Record<string, unknown>;
    };
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ ok: true });
    // Standardized budget fields are advertised even when a spec omits them.
    const advertised = (server as unknown as { _registeredTools: Record<string, { outputSchema?: z.ZodType }> })
      ._registeredTools?.["reddit_fidelity_probe"]?.outputSchema as z.ZodObject | undefined;
    if (advertised !== undefined) {
      expect(Object.keys(advertised.shape)).toEqual(
        expect.arrayContaining(["truncated", "omittedCount", "reason", "applied"]),
      );
    }
    expect(result._meta?.["reddit.untrusted"]).toBeDefined();
  });

  it("the envelope literal is constructed in exactly one place (single seam)", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const defineSrc = readFileSync(path.join(here, "../../src/tools/define.ts"), "utf8");
    const registrySrc = readFileSync(path.join(here, "../../src/tools/registry.ts"), "utf8");
    const allSrc = defineSrc + registrySrc;
    const literal = 'content: [{ type: "text"';
    expect(allSrc.split(literal)).toHaveLength(2); // one occurrence + split tail
    expect(defineSrc).toContain("export function makeToolEnvelope");
    expect(registrySrc).toContain("makeToolEnvelope(");
    expect(registrySrc).not.toContain(literal);
    // The helper is the only producer of resultType / structuredContent / _meta.
    const envelope = makeToolEnvelope({ text: "x", structuredContent: { a: 1 }, meta: { k: "v" } });
    expect(envelope).toEqual({
      content: [{ type: "text", text: "x" }],
      structuredContent: { a: 1 },
      resultType: "complete",
      _meta: { k: "v" },
    });
  });
});

// ---------------------------------------------------------------------------
// P1-8
// ---------------------------------------------------------------------------

describe("P1-8: SEP-2549 cache hint classes", () => {
  it("public reads 30s (user lookups 60s), user-scoped reads 5s, mutations no-store, scope always private", () => {
    const byName = (name: string) => ALL_TOOLS.find((t) => t.name === name)!.cacheable;
    expect(byName("reddit_list_posts")).toEqual({ class: "public-read", ttlMs: 30_000, cacheScope: "private" });
    expect(byName("reddit_get_user")).toMatchObject({ class: "public-read", ttlMs: 60_000 });
    expect(byName("reddit_get_inbox")).toEqual({ class: "user-read", ttlMs: 5_000, cacheScope: "private" });
    expect(byName("reddit_mod_get_queue")).toMatchObject({ class: "user-read", ttlMs: 5_000 });
    expect(byName("reddit_submit_post")).toEqual({ class: "no-store", ttlMs: 0, cacheScope: "private" });
    for (const tool of ALL_TOOLS) {
      expect(tool.cacheable.cacheScope, tool.name).toBe("private");
    }
    expect(cacheHintFor({ name: "x", domain: "write", mutating: true, requiresUserAuth: true }).ttlMs).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// P1-10
// ---------------------------------------------------------------------------

describe("P1-10: standardized budget metadata", () => {
  it("the fragment parses and one canonical line is rendered from the same field", () => {
    const budget = outputBudget({
      truncated: true,
      omittedCount: 3,
      reason: "byte",
      applied: { structuredMaxBytes: 1024 },
    });
    expect(OutputBudgetSchema.parse(budget)).toEqual(budget);
    expect(renderBudgetLine(budget)).toBe(
      "Output truncated: size budget (3 item(s) omitted). Request a smaller page or limit for full items.",
    );
    expect(renderBudgetLine(outputBudget({ truncated: false }))).toBeUndefined();
    expect(OutputBudgetSchema.parse({})).toEqual({});
  });

  it("every budgeted tool output schema declares the fragment fields", () => {
    for (const name of [
      "reddit_list_posts", "reddit_search_posts", "reddit_get_comments", "reddit_get_inbox",
      "reddit_get_my_saved", "reddit_get_user_content", "reddit_mod_get_queue",
      "reddit_mod_get_log", "reddit_mod_modmail_list",
    ]) {
      const spec = ALL_TOOLS.find((t) => t.name === name)!;
      const shape = spec.outputSchema!.shape as Record<string, unknown>;
      for (const field of ["truncated", "omittedCount", "reason", "applied"]) {
        expect(shape[field], `${name}.${field}`).toBeDefined();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// P2-12
// ---------------------------------------------------------------------------

describe("P2-12: status resource snapshot", () => {
  it("matches the availability snapshot and never leaks scope values or secrets", () => {
    const budgets = { structuredMaxBytes: 1024 } as BudgetSettings;
    const snapshot = statusSnapshot(
      { ...availability, grantedScopes: ["identity", "top-secret-scope-value"], userAuthAvailable: true },
      budgets,
    );
    expect(snapshot).toEqual({
      serverVersion: APP_VERSION,
      ...availabilitySnapshot({ ...availability, grantedScopes: ["identity", "top-secret-scope-value"], userAuthAvailable: true }),
      budgets,
    });
    expect(snapshot.grantedScopeCount).toBe(2);
    expect(snapshot.authPresent).toBe(true);
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("top-secret-scope-value");
    expect(serialized).not.toMatch(/refresh|client_secret|password|token/i);
    expect(statusSnapshot({ ...availability, grantedScopes: undefined }, budgets).grantedScopeCount).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// P2-13
// ---------------------------------------------------------------------------

describe("P2-13: untrusted markers derived from output schemas", () => {
  it("discovers human-authored fields, including nested and recursive views", () => {
    expect(untrustedFieldsFromSchema(PostSummarySchema)).toContain("title");
    expect(untrustedFieldsFromSchema(PostSummarySchema)).toContain("excerpt");
    expect(untrustedFieldsFromSchema(CommentViewSchema)).toContain("body");
    expect(untrustedFieldsFromSchema(MessageViewSchema)).toEqual(
      expect.arrayContaining(["body", "subject"]),
    );
    expect(untrustedFieldsFromSchema(z.object({ score: z.number() }))).toEqual([]);
  });

  it("F-03: previously omitted user-authored fields are marked (denylist heuristic)", () => {
    // These were missing from the old hand-maintained allowlist. With the
    // inverted heuristic every non-machine field is reported as untrusted.
    expect(untrustedFieldsFromSchema(ModQueueItemSchema)).toEqual(
      expect.arrayContaining(["title", "body", "author", "reportReasons", "reportedBy"]),
    );
    expect(untrustedFieldsFromSchema(ModLogViewSchema)).toEqual(
      expect.arrayContaining(["action", "mod", "targetTitle", "targetAuthor", "details", "description"]),
    );
    expect(untrustedFieldsFromSchema(BannedUserViewSchema)).toContain("note");
    expect(untrustedFieldsFromSchema(PostDetailSchema)).toEqual(
      expect.arrayContaining(["title", "selftext", "url", "flair", "author"]),
    );
    expect(untrustedFieldsFromSchema(PostSummarySchema)).toEqual(
      expect.arrayContaining(["title", "url", "flair", "author"]),
    );
    expect(untrustedFieldsFromSchema(FlairOptionViewSchema)).toContain("text");
    // Machine-owned ids/counts/flags/timestamps stay out of the marker set.
    const derived = untrustedFieldsFromSchema(ModQueueItemSchema);
    for (const safe of ["thingId", "score", "createdAt", "kind"]) {
      expect(derived, `${safe} must not be marked untrusted`).not.toContain(safe);
    }
  });

  it("every content tool's marker set contains its real user-authored fields", () => {
    const expected: Record<string, string[]> = {
      reddit_list_posts: ["posts.title", "posts.excerpt"],
      reddit_get_post: ["title", "selftext"],
      reddit_get_comments: ["comments.body"],
      reddit_get_inbox: ["messages.body", "messages.subject"],
      reddit_mod_get_queue: ["items.title", "items.body"],
      reddit_mod_get_log: ["entries.targetTitle", "entries.details"],
      reddit_mod_modmail_list: ["conversations.subject", "conversations.messages.body"],
      reddit_get_user_content: ["items.post.title", "items.comment.body"],
    };
    for (const [name, fields] of Object.entries(expected)) {
      const spec = ALL_TOOLS.find((t) => t.name === name)!;
      const derived = untrustedFieldsFromSchema(spec.outputSchema!);
      for (const field of fields) {
        expect(derived, `${name} should mark ${field}`).toContain(field);
      }
    }
  });
});
