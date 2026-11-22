/**
 * Shared harness for the opt-in live conformance suite (plan §15).
 *
 * Nothing in this module talks to Reddit at import time. Every suite is
 * gated on explicit environment variables; without credentials the suites
 * register as `describe.skip`, never as a passing test. When a live run is
 * requested but credentials are missing, guard.test.ts FAILS LOUDLY.
 *
 * Run (all gates must be enabled so the tools are registered):
 *   REDDIT_LIVE_TESTS=1 REDDIT_CLIENT_ID=... REDDIT_CLIENT_SECRET=... \
 *   REDDIT_REFRESH_TOKEN=... REDDIT_TEST_SUBREDDIT=privatesub \
 *   REDDIT_ENABLE_WRITE=true REDDIT_ENABLE_INTERACTIONS=true \
 *   REDDIT_ENABLE_MOD=true REDDIT_ENABLE_MESSAGES=true \
 *   npm run test:live
 *
 * Optional extra opt-ins read by this harness (see report to orchestrator):
 *   REDDIT_LIVE_MOD=1                 — run the read-only moderation suite
 *                                       (the account must moderate the test sub).
 *   REDDIT_LIVE_MESSAGE_RECIPIENT=u   — run the private-message suite against a
 *                                       real, consenting recipient.
 *   REDDIT_LIVE_READ_SUBREDDIT=sub    — public sub used by read.test.ts
 *                                       (default: "announcements").
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { afterAll, describe } from "vitest";
import type { Client } from "@modelcontextprotocol/client";

// ---------------------------------------------------------------------------
// Environment gates
// ---------------------------------------------------------------------------

const trimmed = (value: string | undefined): string => (value ?? "").trim();

/** True only when the caller explicitly asked for live API calls. */
export const liveRequested = process.env.REDDIT_LIVE_TESTS === "1";

/** Private subreddit in which EVERY mutation is created and destroyed. */
export const testSubreddit = trimmed(process.env.REDDIT_TEST_SUBREDDIT);

/** Public subreddit used by the read-only suite (never mutated). */
export const readSubreddit = trimmed(process.env.REDDIT_LIVE_READ_SUBREDDIT) || "announcements";

/** Consenting recipient for the private-message suite. */
export const messageRecipient = trimmed(process.env.REDDIT_LIVE_MESSAGE_RECIPIENT);

function expandHome(filePath: string): string {
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/")) return `${homedir()}/${filePath.slice(2)}`;
  return filePath;
}

/** The refresh token can come from the env or from `npm run login`'s 0600 file. */
function authFilePresent(): boolean {
  const configured = trimmed(process.env.REDDIT_AUTH_FILE) || "~/.config/reddit-mcp-server/auth.json";
  return existsSync(expandHome(configured));
}

/** Human-readable list of missing preconditions (empty means ready to run). */
export function missingLiveCredentials(): string[] {
  const missing: string[] = [];
  if (trimmed(process.env.REDDIT_CLIENT_ID) === "") missing.push("REDDIT_CLIENT_ID");
  if (trimmed(process.env.REDDIT_CLIENT_SECRET) === "") missing.push("REDDIT_CLIENT_SECRET");
  if (trimmed(process.env.REDDIT_REFRESH_TOKEN) === "" && !authFilePresent()) {
    missing.push("REDDIT_REFRESH_TOKEN (or a login token file)");
  }
  return missing;
}

export const hasLiveCredentials = missingLiveCredentials().length === 0;

/** Accepts the same truthy spellings as loadConfig's parseBoolean. */
export function envFlag(name: string): boolean {
  const value = trimmed(process.env[name]).toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

export const moderationOptedIn = envFlag("REDDIT_LIVE_MOD");
export const messagesOptedIn = envFlag("REDDIT_ENABLE_MESSAGES");

const canRead = liveRequested && hasLiveCredentials;
const canMutate = canRead && testSubreddit.length > 0;

/** Read-only suites need credentials + explicit opt-in. */
export const describeLive = canRead ? describe : describe.skip;

/** Mutation suites additionally need a configured private test subreddit. */
export const describeLiveMutations = canMutate ? describe : describe.skip;

/** Moderation suite needs REDDIT_LIVE_MOD (the account must moderate the sub). */
export const describeLiveModeration = canMutate && moderationOptedIn ? describe : describe.skip;

/** Message suite needs the messages gate and a consenting recipient. */
export const describeLiveMessages =
  canMutate && messagesOptedIn && messageRecipient.length > 0 ? describe : describe.skip;

// ---------------------------------------------------------------------------
// Rate / safeguard spacing
// ---------------------------------------------------------------------------

/**
 * The server enforces a 15s minimum interval between content-creating actions
 * (post / comment / edit / message) and Reddit's free tier is 100 QPM (we run
 * at 60). We wait 16s between guarded mutations and ~1.2s between all other
 * API calls, so no test produces a 429 or trips the server safeguard.
 */
const SAFEGUARD_SPACING_MS = 16_000;
const API_PACING_MS = 1_200;
const clock = { lastGuarded: 0, lastAny: 0 };

async function sleepUntil(last: number, minMs: number): Promise<void> {
  const elapsed = Date.now() - last;
  if (last > 0 && elapsed < minMs) {
    await new Promise<void>((resolve) => setTimeout(resolve, minMs - elapsed));
  }
}

/** Wrap a safeguard-guarded mutation (submit post/comment, edit, send message). */
export async function withSpacing<T>(operation: () => Promise<T>): Promise<T> {
  await sleepUntil(clock.lastGuarded, SAFEGUARD_SPACING_MS);
  await sleepUntil(clock.lastAny, API_PACING_MS);
  const now = Date.now();
  clock.lastGuarded = now;
  clock.lastAny = now;
  return operation();
}

/** Wrap a non-guarded API call (vote/save/subscribe/delete/mod read). */
export async function withApiPacing<T>(operation: () => Promise<T>): Promise<T> {
  await sleepUntil(clock.lastAny, API_PACING_MS);
  clock.lastAny = Date.now();
  return operation();
}

// ---------------------------------------------------------------------------
// Connected MCP client
// ---------------------------------------------------------------------------

/**
 * Connect a real in-process MCP client to the real server over the in-memory
 * transport, run `work`, then ALWAYS close both ends. The dependency graph is
 * rebuilt from process.env, so the gates injected by CI apply here too.
 *
 * A stale scope snapshot is deliberately cleared: we WANT the tool call to
 * reach Reddit and fail loudly if a scope is missing, rather than have the
 * registry hide the tool and make a suite vacuously green.
 */
export async function withClient<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const [{ buildDependencies, createMcpServerInstance }, { loadConfig }, { createLogger }, { Client: McpClient }, { InMemoryTransport }, { serveStdio }] =
    await Promise.all([
      import("../../src/server.js"),
      import("../../src/config/index.js"),
      import("../../src/logger.js"),
      import("@modelcontextprotocol/client"),
      import("@modelcontextprotocol/server"),
      import("@modelcontextprotocol/server/stdio"),
    ]);

  const config = loadConfig(process.env);
  const logger = createLogger("warn");
  const deps = await buildDependencies({ config, logger });
  deps.availability.grantedScopes = undefined;

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createMcpServerInstance(deps), { transport: serverTransport });
  const client = new McpClient({ name: "live-conformance", version: "1.0.0" });
  await client.connect(clientTransport);
  try {
    return await work(client);
  } finally {
    await client.close();
    await handle.close();
  }
}

/**
 * Call a tool and unwrap structuredContent. Any `isError` result throws with
 * the Reddit error code + hint so a live failure can never look like a pass.
 */
export async function callTool<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError === true) {
    const meta = (result as { _meta?: { "reddit.error"?: { code?: string; hint?: string } } })._meta;
    const err = meta?.["reddit.error"];
    const detail = JSON.stringify(result.content);
    throw new Error(
      `${name} failed${err?.code ? ` [${err.code}]` : ""}: ${detail}` +
        (err?.hint ? ` — ${err.hint}` : ""),
    );
  }
  return (result.structuredContent ?? {}) as T;
}

// ---------------------------------------------------------------------------
// Cleanup registry — every created thing is deleted, in reverse order
// ---------------------------------------------------------------------------

interface CleanupEntry {
  label: string;
  run: () => Promise<void>;
}

const cleanups: CleanupEntry[] = [];

/** Register a teardown action. Called automatically by the create helpers. */
export function registerCleanup(label: string, run: () => Promise<void>): void {
  cleanups.push({ label, run });
}

/**
 * Run and clear all pending teardowns (LIFO so replies go before parents).
 * Returns the failure messages; callers assert it is empty to prove zero
 * residue. Nothing is thrown here so every remaining item still gets a delete
 * attempt even if one of them fails.
 */
export async function flushCleanups(): Promise<string[]> {
  const pending = cleanups.splice(0, cleanups.length).reverse();
  const failures: string[] = [];
  for (const entry of pending) {
    try {
      await entry.run();
    } catch (cause) {
      failures.push(`${entry.label}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  if (failures.length > 0) {
    console.error(`[live cleanup] ${failures.length} deletion(s) failed:\n  - ${failures.join("\n  - ")}`);
  }
  return failures;
}

/** Install the afterAll safety net on the file that owns the created things. */
export function installCleanupRegistry(): void {
  afterAll(async () => {
    await flushCleanups();
  });
}

/** Register an idempotent-verified deletion for a thing created by a test. */
export function registerDeletion(client: Client, thingId: string): void {
  registerCleanup(`delete ${thingId}`, async () => {
    const result = await withApiPacing(() =>
      callTool<{ deleted: boolean }>(client, "reddit_delete_content", {
        thing_id: thingId,
        confirm: true,
      }),
    );
    if (result.deleted !== true) {
      throw new Error(`delete(${thingId}) did not report deleted=true`);
    }
  });
}

// ---------------------------------------------------------------------------
// Content helpers (create + auto-register cleanup)
// ---------------------------------------------------------------------------

/** Unique, <=300-char title for a throwaway post. */
export function uniqueTitle(prefix = "MCP live test"): string {
  return `${prefix} ${new Date().toISOString()} ${randomUUID().slice(0, 8)}`;
}

/** Create a self-post inside the private test sub and register its deletion. */
export async function createSelfPost(
  client: Client,
  subreddit: string,
  title: string,
  text: string,
): Promise<string> {
  const created = await withSpacing(() =>
    callTool<{ thingId: string }>(client, "reddit_submit_post", {
      subreddit,
      title,
      kind: "self",
      text,
      send_replies: false,
    }),
  );
  registerDeletion(client, created.thingId);
  return created.thingId;
}

/** Reply to a post/comment and register the reply's deletion. */
export async function createComment(
  client: Client,
  parentId: string,
  text: string,
): Promise<string> {
  const created = await withSpacing(() =>
    callTool<{ thingId: string }>(client, "reddit_submit_comment", {
      parent_id: parentId,
      text,
    }),
  );
  registerDeletion(client, created.thingId);
  return created.thingId;
}
