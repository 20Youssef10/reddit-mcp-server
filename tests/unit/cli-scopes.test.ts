import { describe, expect, it } from "vitest";
import { fetchScopes, formatScopes } from "../../src/cli.js";
import type { RedditScopesResponse } from "../../src/reddit/types.js";
import { createMockHttp } from "../fixtures/mock-http.js";

/**
 * Fixture response shaped like Reddit's public `GET /api/v1/scopes` catalogue.
 * The `id` values are opaque identifiers; only `name` and `description` are
 * ever rendered by the CLI, and neither the token nor its value is echoed.
 */
const SCOPES_FIXTURE: RedditScopesResponse = {
  scopes: {
    vote: { id: 2, name: "vote", description: "Vote on links and comments" },
    identity: { id: 1, name: "identity", description: "Your username and account information" },
    modconfig: { id: 3, name: "modconfig", description: "Manage subreddit configuration" },
  },
};

describe("CLI scope probe", () => {
  it("GETs /api/v1/scopes with the bearer token and no other secrets", async () => {
    const mock = createMockHttp([
      { method: "GET", match: "/api/v1/scopes", status: 200, body: SCOPES_FIXTURE },
    ]);

    const payload = await fetchScopes("secret-user-token", "test-agent", mock.fetchImpl);

    expect(payload).toEqual(SCOPES_FIXTURE);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.url).toBe("https://oauth.reddit.com/api/v1/scopes");
    expect(mock.calls[0]!.method).toBe("GET");
    expect(mock.calls[0]!.headers.authorization).toBe("Bearer secret-user-token");
    expect(mock.calls[0]!.headers["user-agent"]).toBe("test-agent");
  });

  it("prints a stable, sorted, secret-free enumeration", () => {
    const text = formatScopes(SCOPES_FIXTURE);

    expect(text).toContain("scope count: 3");
    // Sorted by name via localeCompare("en"): identity < modconfig < vote.
    const rendered = text
      .split("\n")
      .filter((line) => line.includes("\t"))
      .map((line) => line.split("\t")[0]);
    expect(rendered).toEqual(["identity", "modconfig", "vote"]);
    // Descriptions are present; the token value is never emitted.
    expect(text).toContain("Vote on links and comments");
    expect(text).not.toContain("secret-user-token");
    expect(text).not.toContain("Bearer");
  });

  it("is deterministic regardless of fixture key insertion order", () => {
    const reordered: RedditScopesResponse = {
      scopes: {
        modconfig: { id: 3, name: "modconfig", description: "Manage subreddit configuration" },
        vote: { id: 2, name: "vote", description: "Vote on links and comments" },
        identity: { id: 1, name: "identity", description: "Your username and account information" },
      },
    };
    expect(formatScopes(reordered)).toBe(formatScopes(SCOPES_FIXTURE));
  });

  it("handles an empty/absent scopes map", () => {
    expect(formatScopes({})).toBe(
      "reddit-mcp-server scope probe — GET /api/v1/scopes\nscope count: 0\n\n",
    );
  });

  it("throws on a non-OK response", async () => {
    const mock = createMockHttp([
      { method: "GET", match: "/api/v1/scopes", status: 401, body: {} },
    ]);
    await expect(fetchScopes("token", "agent", mock.fetchImpl)).rejects.toThrow(/401/);
  });
});
