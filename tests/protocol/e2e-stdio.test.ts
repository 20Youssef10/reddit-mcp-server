/**
 * End-to-end stdio test: spawns the BUILT server (dist/index.js) as a real
 * child process via the SDK's StdioClientTransport — the same way MCP hosts
 * run it. Verifies AC-2 (clean config errors, no crash) and the tool surface
 * over the real process boundary.
 *
 * Requires `npm run build` first (CI runs build before test).
 */

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serverEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "index.js");

async function withSpawnedServer(
  env: Record<string, string>,
  fn: (client: Client) => Promise<void>,
): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: {
      ...env,
      // Keep the child quiet and isolated from the host environment.
      NODE_ENV: "test",
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "e2e", version: "1.0.0" });
  await client.connect(transport);
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}

describe("e2e: spawned stdio server (dist/index.js)", () => {
  it("AC-2: starts without credentials; tools/list works; tool calls fail cleanly", async () => {
    await withSpawnedServer(
      {
        PATH: process.env.PATH ?? "",
      },
      async (client) => {
        const listed = await client.listTools();
        expect(listed.tools).toHaveLength(9);
        const result = await client.callTool({
          name: "reddit_get_subreddit",
          arguments: { subreddit: "test" },
        });
        expect(result.isError).toBe(true);
        const text = (result.content[0] as { text: string }).text;
        expect(text).toContain("REDDIT_CLIENT_ID");
        expect(text).not.toMatch(/at \S+ \(/);
      },
    );
  }, 30_000);

  it("gates surface tools only with both gate AND user auth", async () => {
    await withSpawnedServer(
      {
        REDDIT_CLIENT_ID: "x",
        REDDIT_CLIENT_SECRET: "y",
        REDDIT_ENABLE_WRITE: "true",
        PATH: process.env.PATH ?? "",
      },
      async (client) => {
        const listed = await client.listTools();
        // Gate on, but no refresh token: write tools hidden, user reads hidden.
        expect(listed.tools.map((t) => t.name)).toEqual([
          "reddit_get_comments",
          "reddit_get_post",
          "reddit_get_subreddit",
          "reddit_get_subreddit_rules",
          "reddit_get_user",
          "reddit_get_user_content",
          "reddit_list_posts",
          "reddit_search_posts",
          "reddit_search_subreddits",
        ]);
      },
    );
  }, 30_000);
});
