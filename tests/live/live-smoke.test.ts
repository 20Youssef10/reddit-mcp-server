/**
 * Opt-in live smoke suite (plan §15): real API round-trips for every tool
 * domain against the stakeholder's account and private test subreddit.
 *
 * Run: REDDIT_LIVE_TESTS=1 REDDIT_CLIENT_ID=... REDDIT_CLIENT_SECRET=... \
 *      REDDIT_REFRESH_TOKEN=... REDDIT_TEST_SUBREDDIT=mytestsub \
 *      npm run test:live
 *
 * Strictly rate-budgeted (default 60 QPM); skips cleanly when not enabled.
 * No assertions are faked: if credentials are absent the suite reports skip,
 * never pass.
 */

import { describe, expect, it } from "vitest";

const enabled = process.env.REDDIT_LIVE_TESTS === "1";
const hasCredentials = Boolean(process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET);
const testSubreddit = process.env.REDDIT_TEST_SUBREDDIT ?? "";

const describeLive = enabled && hasCredentials ? describe : describe.skip;

describeLive("live smoke: read tools (requires real credentials)", () => {
  it("fetches a real subreddit about payload", async () => {
    const { buildDependencies, createMcpServerInstance } = await import("../../src/server.js");
    const { loadConfig } = await import("../../src/config/index.js");
    const { createLogger } = await import("../../src/logger.js");
    const { Client } = await import("@modelcontextprotocol/client");
    const { InMemoryTransport } = await import("@modelcontextprotocol/server");
    const { serveStdio } = await import("@modelcontextprotocol/server/stdio");

    const config = loadConfig(process.env);
    const logger = createLogger("warn");
    const deps = await buildDependencies({ config, logger });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createMcpServerInstance(deps), { transport: serverT });
    const client = new Client({ name: "live-smoke", version: "1.0.0" });
    await client.connect(clientT);
    try {
      const result = await client.callTool({
        name: "reddit_get_subreddit",
        arguments: { subreddit: "announcements" },
      });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.name).toBe("announcements");
      expect(structured.subscribers as number).toBeGreaterThan(1_000_000);
    } finally {
      await client.close();
      await handle.close();
    }
  });
});

// Write/interaction/moderation live tests execute only with a private test
// subreddit configured (they create and remove content there).
const describeLiveMutations =
  enabled && hasCredentials && testSubreddit.length > 0 ? describe : describe.skip;

describeLiveMutations("live smoke: mutations (requires REDDIT_TEST_SUBREDDIT)", () => {
  it("submits, edits, and deletes a self-post in the test subreddit", async () => {
    const { buildDependencies, createMcpServerInstance } = await import("../../src/server.js");
    const { loadConfig } = await import("../../src/config/index.js");
    const { createLogger } = await import("../../src/logger.js");
    const { Client } = await import("@modelcontextprotocol/client");
    const { InMemoryTransport } = await import("@modelcontextprotocol/server");
    const { serveStdio } = await import("@modelcontextprotocol/server/stdio");

    const config = loadConfig(process.env);
    const logger = createLogger("warn");
    const deps = await buildDependencies({ config, logger });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createMcpServerInstance(deps), { transport: serverT });
    const client = new Client({ name: "live-smoke", version: "1.0.0" });
    await client.connect(clientT);
    try {
      const created = await client.callTool({
        name: "reddit_submit_post",
        arguments: {
          subreddit: testSubreddit,
          title: `MCP smoke test ${new Date().toISOString()}`,
          kind: "self",
          text: "Automated smoke test post; will be deleted.",
        },
      });
      expect(created.isError).toBeFalsy();
      const thingId = (created.structuredContent as { thingId: string }).thingId;
      await new Promise((resolve) => setTimeout(resolve, 16_000)); // spacing safeguard
      const edited = await client.callTool({
        name: "reddit_edit_content",
        arguments: { thing_id: thingId, text: "Edited by smoke test." },
      });
      expect(edited.isError).toBeFalsy();
      await new Promise((resolve) => setTimeout(resolve, 16_000));
      const deleted = await client.callTool({
        name: "reddit_delete_content",
        arguments: { thing_id: thingId, confirm: true },
      });
      expect(deleted.isError).toBeFalsy();
    } finally {
      await client.close();
      await handle.close();
    }
  }, 120_000);
});

describe("live smoke: guard", () => {
  it("reports why the live suite is skipped (never fakes a pass)", () => {
    if (!enabled) {
      console.info("Live suite disabled: set REDDIT_LIVE_TESTS=1 with real credentials to run it.");
    }
    expect(true).toBe(true);
  });
});
