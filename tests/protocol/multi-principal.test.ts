/**
 * Stage 6 S5 — protocol-level multi-user isolation.
 *
 * Two principals with different stored Reddit scopes get different McpServer
 * instances with different tools/list. A restricted principal cannot invoke a
 * tool hidden from it, even by direct tools/call. The per-principal instance
 * cache is bounded and evicts on scope change / explicit relink.
 */

import { afterEach, describe, expect, it } from "vitest";
import { InMemoryTransport, type McpServer } from "@modelcontextprotocol/server";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { Client } from "@modelcontextprotocol/client";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, computeScopesForGates } from "../../src/config/index.js";
import { createLogger } from "../../src/logger.js";
import { principalId, type Principal } from "../../src/auth/principal.js";
import {
  buildDependencies,
  getOrCreatePerPrincipalServer,
  serverInstanceKey,
  ServerInstanceCache,
  createMcpServerInstance,
  type ServerDependencies,
} from "../../src/server.js";
import { createMockHttp, TOKEN_URL_SUBSTRING } from "../fixtures/mock-http.js";
import { tokenResponseFixture } from "../fixtures/reddit.js";

const allGates = { write: true, interactions: true, messages: true, mod: true };
const FULL_SCOPES = computeScopesForGates(allGates);
const READ_SCOPES = ["identity", "read", "history", "mysubreddits", "privatemessages"];

const readOnly: Principal = {
  id: principalId("https://issuer.example", "alice"),
  issuer: "https://issuer.example",
  subject: "alice",
  redditScopes: READ_SCOPES,
};
const privileged: Principal = {
  id: principalId("https://issuer.example", "bob"),
  issuer: "https://issuer.example",
  subject: "bob",
  redditScopes: FULL_SCOPES,
};

const opened: Array<{ client: Client; handle: StdioServerHandle }> = [];
let dir: string;
let deps: ServerDependencies;

async function setup() {
  dir = mkdtempSync(path.join(os.tmpdir(), "multi-principal-"));
  const mock = createMockHttp([
    { method: "POST", match: TOKEN_URL_SUBSTRING, respond: () => ({ status: 200, body: tokenResponseFixture() }) },
  ]);
  const config = loadConfig(
    {
      REDDIT_CLIENT_ID: "id",
      REDDIT_CLIENT_SECRET: "secret",
      REDDIT_REFRESH_TOKEN: "rt",
      REDDIT_AUTH_FILE: path.join(dir, "auth.json"),
      REDDIT_AUDIT_LOG: path.join(dir, "audit.jsonl"),
      REDDIT_SAFEGUARD_FILE: path.join(dir, "safeguards.json"),
      REDDIT_ENABLE_WRITE: "true",
      REDDIT_ENABLE_INTERACTIONS: "true",
      REDDIT_ENABLE_MESSAGES: "true",
      REDDIT_ENABLE_MOD: "true",
    },
    { authFilePath: path.join(dir, "auth.json"), auditLogPath: path.join(dir, "audit.jsonl") },
  );
  deps = await buildDependencies({ config, logger: createLogger("silent"), fetchImpl: mock.fetchImpl });
}

async function connect(factory: () => McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  // serveStdio is what marks an instance modern (server/discover probing);
  // a raw server.connect() would force the 2025-era handshake.
  const handle = serveStdio(factory, { transport: serverTransport, legacy: "serve" });
  const client = new Client(
    { name: "multi-principal-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(clientTransport);
  opened.push({ client, handle });
  return client;
}

afterEach(async () => {
  for (const { client, handle } of opened.splice(0)) {
    await client.close().catch(() => undefined);
    await handle.close().catch(() => undefined);
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("per-principal tools/list and direct-call denial", () => {
  it("different scopes yield different tool surfaces; hidden tools cannot be invoked", async () => {
    await setup();
    const cache = new ServerInstanceCache(10);
    const restricted = await connect(() => getOrCreatePerPrincipalServer(deps, readOnly, cache));
    const full = await connect(() => getOrCreatePerPrincipalServer(deps, privileged, cache));

    const restrictedNames = (await restricted.listTools()).tools.map((t) => t.name);
    const fullNames = (await full.listTools()).tools.map((t) => t.name);
    expect(restrictedNames).not.toContain("reddit_submit_post");
    expect(restrictedNames).not.toContain("reddit_vote");
    expect(restrictedNames).toContain("reddit_get_me");
    expect(fullNames).toContain("reddit_submit_post");
    expect(fullNames).toHaveLength(39);

    // Direct tools/call on the restricted server cannot reach the hidden tool:
    // it is not registered there, so the SDK rejects it outright.
    await expect(
      restricted.callTool({
        name: "reddit_submit_post",
        arguments: { subreddit: "test", title: "hi", kind: "self", text: "body" },
      }),
    ).rejects.toThrow(/not found/i);

    // Instructions (H7) reflect each principal's own granted-scope count.
    expect(restricted.getInstructions()).toContain(`known (${READ_SCOPES.length} scopes)`);
    expect(full.getInstructions()).toContain(`known (${FULL_SCOPES.length} scopes)`);
  });

  it("stdio path uses exactly one instance with the base boot-time surface", async () => {
    await setup();
    const first = createMcpServerInstance(deps);
    const client = await connect(() => first);
    expect((await client.listTools()).tools).toHaveLength(39);
    // No principal supplied -> availabilityForPrincipal returns the base object.
    expect(createMcpServerInstance(deps)).not.toBe(first); // fresh instance per connection, as serveStdio does
  });
});

describe("bounded per-principal server cache", () => {
  it("reuses by (principalId, scope fingerprint) and evicts on scope change", async () => {
    await setup();
    const cache = new ServerInstanceCache(2);
    const a1 = getOrCreatePerPrincipalServer(deps, readOnly, cache);
    const a2 = getOrCreatePerPrincipalServer(deps, readOnly, cache);
    expect(a2).toBe(a1);
    expect(cache.size).toBe(1);
    expect(cache.get(serverInstanceKey(readOnly, deps.availability))).toBe(a1);

    const changed: Principal = { ...readOnly, redditScopes: [...READ_SCOPES, "submit"] };
    const a3 = getOrCreatePerPrincipalServer(deps, changed, cache);
    expect(a3).not.toBe(a1);
    expect(cache.size).toBe(2);

    // Cap of 2: adding a third evicts the least-recently-used entry.
    getOrCreatePerPrincipalServer(deps, privileged, cache);
    expect(cache.size).toBe(2);
    expect(cache.has(serverInstanceKey(readOnly, deps.availability))).toBe(false);

    // Explicit relink eviction.
    cache.clear();
    getOrCreatePerPrincipalServer(deps, readOnly, cache);
    expect(cache.invalidatePrincipal(readOnly.id)).toBe(1);
    expect(cache.size).toBe(0);
  });

  it("rejects an invalid cache capacity", () => {
    expect(() => new ServerInstanceCache(0)).toThrow();
  });
});
