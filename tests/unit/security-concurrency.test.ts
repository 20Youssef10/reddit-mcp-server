/**
 * Security regression tests (F-01 TOCTOU, F-04 shared-scope race).
 *
 * F-01: two concurrent calls to a capped, safeguarded mutation must not both
 *       pass check() before either records(). Exactly one succeeds.
 * F-04: AsyncLocalStorage must keep each concurrent tool call's OAuth scope
 *       isolated so a slow call's 403 cannot be attributed to another tool.
 */

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "../../src/tools/registry.js";
import type { ToolContext, ToolSpec } from "../../src/tools/define.js";
import { defineTool, annotationsFor } from "../../src/tools/define.js";
import { SafeguardService, type SafeguardStorage } from "../../src/services/safeguards.js";
import { getScope, runWithScope } from "../../src/util/request-context.js";
import type { SafeguardSettings } from "../../src/config/index.js";

const allGates = { write: true, interactions: true, messages: true, mod: true };

function makeStorage() {
  let contents: string | undefined;
  return {
    read: () => contents,
    write: (value: string) => {
      contents = value;
    },
    snapshot: () =>
      contents === undefined
        ? undefined
        : (JSON.parse(contents) as { history: { post?: number[] }; lastMutationAt: number }),
  } satisfies SafeguardStorage & { snapshot: () => { history: { post?: number[] }; lastMutationAt: number } | undefined };
}

function makeSettings(overrides: Partial<SafeguardSettings> = {}): SafeguardSettings {
  return { postsPerHour: 1, commentsPerHour: 5, messagesPerHour: 5, minIntervalMs: 0, ...overrides };
}

function makeSubmitCtx(storage: SafeguardStorage, settings: SafeguardSettings, now = 1_000_000) {
  const submitPost = vi.fn().mockImplementation(async () => {
    // Widen the check -> await -> record window; without the mutex both calls
    // would observe an empty history and both succeed (the TOCTOU bug).
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    return { thingId: "t3_race" };
  });
  const ctx = {
    reddit: { submitPost },
    safeguards: new SafeguardService(settings, () => now, storage),
    audit: { record: vi.fn().mockResolvedValue(true) },
    cache: { invalidateUserScoped: vi.fn() },
    logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as ToolContext;
  return { ctx, submitPost };
}

type Envelope = { isError?: boolean; _meta?: Record<string, { code?: string }> };

describe("F-01: guarded mutation serialization (TOCTOU)", () => {
  it("two concurrent posts against a 1/hour cap: exactly one succeeds, one RATE_LIMITED", async () => {
    // Avoid registering a synthetic spec twice; call the real tool directly.
    const storage = makeStorage();
    const { ctx, submitPost } = makeSubmitCtx(storage, makeSettings({ postsPerHour: 1, minIntervalMs: 0 }));
    const server = new McpServer({ name: "t", version: "1" });
    const { submitPostTool } = await import("../../src/tools/write/submit-post.js");
    const [tool] = registerTools(server, [submitPostTool], ctx, {
      profile: "full",
      gates: allGates,
      userAuthAvailable: true,
    });
    const input = { subreddit: "test", title: "race", kind: "self", text: "body" };
    const results = (await Promise.all([
      tool!.handler(input as never, {} as never),
      tool!.handler(input as never, {} as never),
    ])) as Envelope[];

    expect(results.filter((r) => r.isError !== true)).toHaveLength(1);
    const blocked = results.find((r) => r.isError === true)!;
    expect(blocked._meta?.["reddit.error"]?.code).toBe("RATE_LIMITED");
    expect(submitPost).toHaveBeenCalledTimes(1);
    const snapshot = storage.snapshot()!;
    expect(snapshot.history.post).toHaveLength(1);
    expect(snapshot.history.post![0]).toBe(1_000_000);
  });

  it("two concurrent posts under a 15s spacing rule: exactly one succeeds", async () => {
    const storage = makeStorage();
    const { ctx, submitPost } = makeSubmitCtx(storage, makeSettings({ postsPerHour: 5, minIntervalMs: 15_000 }));
    const server = new McpServer({ name: "t", version: "1" });
    const { submitPostTool } = await import("../../src/tools/write/submit-post.js");
    const [tool] = registerTools(server, [submitPostTool], ctx, {
      profile: "full",
      gates: allGates,
      userAuthAvailable: true,
    });
    const input = { subreddit: "test", title: "race", kind: "self", text: "body" };
    const results = (await Promise.all([
      tool!.handler(input as never, {} as never),
      tool!.handler(input as never, {} as never),
    ])) as Envelope[];

    expect(results.filter((r) => r.isError !== true)).toHaveLength(1);
    const blocked = results.find((r) => r.isError === true)!;
    expect(blocked._meta?.["reddit.error"]?.code).toBe("RATE_LIMITED");
    expect(submitPost).toHaveBeenCalledTimes(1);
    expect(storage.snapshot()!.lastMutationAt).toBe(1_000_000);
  });

  it("a failed handler does not consume budget", async () => {
    const storage = makeStorage();
    const { ctx, submitPost } = makeSubmitCtx(storage, makeSettings({ postsPerHour: 1, minIntervalMs: 0 }));
    submitPost.mockImplementationOnce(async () => {
      throw new Error("upstream failed");
    });
    const server = new McpServer({ name: "t", version: "1" });
    const { submitPostTool } = await import("../../src/tools/write/submit-post.js");
    const [tool] = registerTools(server, [submitPostTool], ctx, {
      profile: "full",
      gates: allGates,
      userAuthAvailable: true,
    });
    const input = { subreddit: "test", title: "race", kind: "self", text: "body" };
    const failed = (await tool!.handler(input as never, {} as never)) as Envelope;
    expect(failed.isError).toBe(true);
    expect(storage.snapshot()).toBeUndefined(); // no record() happened
    // Budget still available: a subsequent call succeeds.
    const ok = (await tool!.handler(input as never, {} as never)) as Envelope;
    expect(ok.isError).not.toBe(true);
    expect(storage.snapshot()!.history.post).toHaveLength(1);
  });
});

describe("F-04: request-scoped OAuth context", () => {
  it("getScope() is isolated across concurrent runWithScope calls", async () => {
    const slow = runWithScope({ requiredScopes: ["submit"], gate: "write" }, async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
      return getScope();
    });
    const fast = runWithScope({ requiredScopes: ["modlog"], gate: "mod" }, async () => getScope());
    const [slowScope, fastScope] = await Promise.all([slow, fast]);
    expect(slowScope).toEqual({ requiredScopes: ["submit"], gate: "write" });
    expect(fastScope).toEqual({ requiredScopes: ["modlog"], gate: "mod" });
  });

  it("getScope() is undefined outside a tool call", () => {
    expect(getScope()).toBeUndefined();
  });

  it("registry binds each concurrent tool call's own scope", async () => {
    function scopeProbe(name: string, scopes: string[], gate: "write" | "mod"): ToolSpec {
      return defineTool({
        name,
        title: name,
        description: "scope probe tool used by the F-04 regression test",
        domain: gate === "mod" ? "moderation" : "write",
        gate,
        requiresUserAuth: true,
        requiredScopes: scopes,
        profile: "full",
        annotations: annotationsFor("read"),
        inputSchema: z.object({}),
        outputSchema: z.object({ scope: z.string(), gate: z.string() }),
        mutating: false,
        handler: async () => {
          if (name === "reddit_scope_slow") await new Promise<void>((resolve) => setTimeout(resolve, 15));
          const current = getScope();
          return {
            data: { scope: current?.requiredScopes[0] ?? "none", gate: current?.gate ?? "none" },
            text: "probe",
          };
        },
      });
    }
    const ctx = {
      logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
      safeguards: { check: vi.fn(), record: vi.fn() },
    } as unknown as ToolContext;
    const server = new McpServer({ name: "t", version: "1" });
    const [slow, fast] = registerTools(
      server,
      [scopeProbe("reddit_scope_slow", ["submit"], "write"), scopeProbe("reddit_scope_fast", ["modlog"], "mod")],
      ctx,
      { profile: "full", gates: allGates, userAuthAvailable: true },
    );
    const results = (await Promise.all([
      slow!.handler({} as never, {} as never),
      fast!.handler({} as never, {} as never),
    ])) as Array<{ structuredContent?: { scope: string; gate: string } }>;
    expect(results[0]!.structuredContent).toEqual({ scope: "submit", gate: "write" });
    expect(results[1]!.structuredContent).toEqual({ scope: "modlog", gate: "mod" });
  });
});
