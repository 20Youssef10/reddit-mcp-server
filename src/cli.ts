#!/usr/bin/env node

/**
 * CLI entrypoint: `login`, `doctor`, `scopes`, `logout` (plan §10.3).
 *
 * login  — authorisation-code flow (duration=permanent), stores the refresh
 *          token in a 0600 file. The token is never printed.
 * doctor — config + connectivity + scopes check (surfaces Responsible Builder
 *          Policy registration failures distinctly, R-02).
 * scopes — probes GET /api/v1/scopes with the user token and prints a stable,
 *          secret-free enumeration of every scope Reddit advertises. This is
 *          the live scope probe the tool→scope matrix (docs/scope-matrix.md)
 *          is pending; no credentials/tokens are ever printed.
 * logout — removes the stored token file; with --principal in http mode it
 *          also unlinks the encrypted per-user record (best-effort revocation).
 * migrate-auth — explicitly migrates a v1 single-user auth file into the
 *          encrypted per-user store for a caller-supplied, authenticated
 *          principal. Never auto-binds to a principal.
 */

import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeScopesForGates, describeConfig, loadConfig } from "./config/index.js";
import {
  REDDIT_API_BASE_URL,
  REDDIT_AUTHORIZE_URL,
  TokenManager,
  deleteAuthFile,
  expandHome,
  readAuthFile,
  writeAuthFile,
} from "./reddit/auth.js";
import type { FetchLike } from "./reddit/fetch-like.js";
import type { RedditScopesResponse, RedditUserData } from "./reddit/types.js";
import { describeBudgets } from "./services/budget.js";
import { Keyring, loadMasterKey } from "./store/keyring.js";
import { FileTokenStore, migrateV1Record } from "./store/token-store.js";

type Command = "login" | "doctor" | "scopes" | "logout" | "migrate-auth";

function usage(): never {
  process.stdout.write(
    [
      "reddit-mcp-server CLI",
      "",
      "Usage:",
      "  reddit-mcp-cli login    Authorise the server and store a refresh token (0600 file)",
      "  reddit-mcp-cli doctor   Check configuration, credentials, connectivity, and scopes",
      "  reddit-mcp-cli scopes   Enumerate Reddit OAuth scopes via GET /api/v1/scopes (needs login)",
      "  reddit-mcp-cli logout [--principal <id>]   Delete the stored token file; unlink a remote record in http mode",
      "  reddit-mcp-cli migrate-auth --principal <id> [--remove-source]   Migrate a v1 auth file into the encrypted per-user store",
      "",
    ].join("\n"),
  );
  process.exit(1);
}

/** Minimal flag parser: `--principal <id>` (value) and boolean switches. */
interface CliFlags {
  values: Map<string, string>;
  switches: Set<string>;
}

function parseFlags(args: string[]): CliFlags {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg?.startsWith("--")) continue;
    const name = arg.slice(2);
    const next = args[index + 1];
    if ((name === "principal" || name === "principal-id") && next && !next.startsWith("--")) {
      values.set("principal", next);
      index += 1;
    } else {
      switches.add(name);
    }
  }
  return { values, switches };
}

/** Short, secret-free digest for CLI output (never print a raw principal id). */
function principalDigest(principalId: string): string {
  return createHash("sha256").update(principalId, "utf8").digest("hex").slice(0, 16);
}

/** Exported so the command dispatch can be unit-tested with mocked IO. */
export async function main(): Promise<void> {
  const command = process.argv[2] as Command | undefined;
  if (
    command !== "login" &&
    command !== "doctor" &&
    command !== "scopes" &&
    command !== "logout" &&
    command !== "migrate-auth"
  ) {
    usage();
  }

  const flags = parseFlags(process.argv.slice(3));
  const config = loadConfig(process.env);

  if (command === "logout") {
    // Remote unlink is explicitly opt-in and must never block local deletion.
    await runLogout(config, flags);
    await deleteAuthFile(config.authFilePath);
    process.stdout.write(`Removed token file (${config.authFilePath}).\n`);
    return;
  }

  if (command === "migrate-auth") {
    await runMigrateAuth(config, flags);
    return;
  }

  if (!config.clientId || !config.clientSecret) {
    process.stdout.write(
      "Missing REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET. Set them in the environment first " +
        "(see README setup), then re-run this command.\n",
    );
    process.exit(1);
  }

  const tokenManager = new TokenManager({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    userAgent: config.userAgent,
    refreshToken: config.refreshToken,
    legacyUsername: config.legacyUsername,
    legacyPassword: config.legacyPassword,
    authFilePath: config.authFilePath,
    fetchImpl: (url, init) => fetch(url, init),
  });

  if (command === "login") {
    await login(config, tokenManager);
    return;
  }

  if (command === "scopes") {
    await runScopes(config, tokenManager);
    return;
  }

  await doctor(config, tokenManager);
}

/**
 * Optional remote half of `logout`. Every failure is contained here so the
 * local token file is always removed by `main()` afterwards.
 */
async function runLogout(
  config: ReturnType<typeof loadConfig>,
  flags: CliFlags,
): Promise<void> {
  const principalId = flags.values.get("principal");
  if (!principalId && !flags.switches.has("remote")) return;
  if (!principalId) {
    process.stdout.write(
      "logout --remote requires --principal <id>; the local token file will still be removed.\n",
    );
    return;
  }
  if (config.transport !== "http") {
    process.stdout.write(
      "HINT: remote unlink requires MCP_TRANSPORT=http; the local token file will still be removed.\n",
    );
    return;
  }
  try {
    const key = await loadMasterKey(config);
    const store = new FileTokenStore({
      dir: config.tokenStoreDir,
      keyring: new Keyring(key),
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      userAgent: config.userAgent,
    });
    const result = await store.unlink(principalId);
    const digest = principalDigest(principalId);
    process.stdout.write(
      result.removed
        ? `Unlinked remote token record (principal digest sha256:${digest}).\n`
        : `No remote token record for principal digest sha256:${digest}.\n`,
    );
    if (!result.revoked) {
      process.stdout.write(
        "HINT: Reddit revocation was unavailable or not configured; the local record was removed. " +
          "Revoke the token from Reddit if it must be invalidated immediately.\n",
      );
    }
  } catch {
    // Never echo the error: it may include paths or upstream response details.
    process.stdout.write("Remote unlink failed; the local token file will still be removed.\n");
  }
}

/** Explicit v1 -> v2 migration; the principal MUST be supplied by the caller. */
async function runMigrateAuth(
  config: ReturnType<typeof loadConfig>,
  flags: CliFlags,
): Promise<void> {
  const principalId = flags.values.get("principal");
  if (!principalId) {
    process.stdout.write(
      "migrate-auth requires --principal <id>; a v1 token is never auto-bound to a principal.\n",
    );
    process.exit(1);
  }

  const key = await loadMasterKey(config);
  const v1 = await readAuthFile(config.authFilePath);
  if (!v1) {
    process.stdout.write(
      `No v1 auth file found at ${config.authFilePath}. Run \`npm run login\` first.\n`,
    );
    process.exit(1);
  }
  const store = new FileTokenStore({
    dir: config.tokenStoreDir,
    keyring: new Keyring(key),
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    userAgent: config.userAgent,
  });
  const result = await migrateV1Record(v1, principalId, {
    store,
    sourcePath: config.authFilePath,
    removeSource: flags.switches.has("remove-source"),
  });

  process.stdout.write(
    [
      "v1 token migrated into the encrypted per-principal store.",
      `principal digest: sha256:${principalDigest(principalId)}`,
      result.sourceRenamedTo
        ? `source renamed to ${result.sourceRenamedTo}`
        : `source left intact at ${config.authFilePath}`,
      "",
    ].join("\n"),
  );
}

/**
 * Fetch Reddit's advertised scope catalogue. Exported (with `formatScopes`)
 * so the probe is unit-testable without spawning a process; production passes
 * the global fetch via the command wrapper below.
 */
export async function fetchScopes(
  token: string,
  userAgent: string,
  fetchImpl: FetchLike,
): Promise<RedditScopesResponse> {
  const response = await fetchImpl(`${REDDIT_API_BASE_URL}/api/v1/scopes`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": userAgent,
    },
  });
  if (!response.ok) {
    throw new Error(`/api/v1/scopes returned HTTP ${response.status}.`);
  }
  return (await response.json()) as RedditScopesResponse;
}

/**
 * Stable, secret-free rendering of a scopes response. Scope names are sorted
 * with `localeCompare("en")` so output is byte-identical across runs and key
 * insertion orders. Only the public name + description are emitted — no token,
 * credential, or Authorisation header value ever reaches stdout.
 */
export function formatScopes(payload: RedditScopesResponse): string {
  const entries = Object.entries(payload.scopes ?? {}).sort(([a], [b]) => a.localeCompare(b, "en"));
  const lines = [
    "reddit-mcp-server scope probe — GET /api/v1/scopes",
    `scope count: ${entries.length}`,
    "",
  ];
  for (const [name, scope] of entries) {
    lines.push(`${name}\t${scope?.description ?? ""}`);
  }
  lines.push("");
  return lines.join("\n");
}

/** `scopes` command: probe the live API and write the enumeration to stdout. */
async function runScopes(
  config: ReturnType<typeof loadConfig>,
  tokenManager: TokenManager,
): Promise<void> {
  if (!(await tokenManager.hasUserAuth())) {
    process.stdout.write(
      "No user authorisation is configured. Run `npm run login` first, then re-run " +
        "`reddit-mcp-cli scopes`.\n",
    );
    process.exit(1);
  }
  try {
    const token = await tokenManager.getUserToken();
    const payload = await fetchScopes(token, config.userAgent, (url, init) => fetch(url, init));
    process.stdout.write(formatScopes(payload));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`Scope probe failed: ${message}\n`);
    process.stdout.write(
      "HINT: run `npm run doctor` to check credentials and connectivity; if your granted " +
        "scopes are stale, re-run `npm run login` and restart.\n",
    );
    process.exit(1);
  }
}

async function login(
  config: ReturnType<typeof loadConfig>,
  tokenManager: TokenManager,
): Promise<void> {
  const scopes = computeScopesForGates(config.gates);
  const state = randomBytes(24).toString("hex");
  const redirectUrl = new URL(config.redirectUri);
  if (redirectUrl.protocol !== "http:" || redirectUrl.hostname !== "localhost") {
    process.stdout.write(
      `REDDIT_REDIRECT_URI must be an http://localhost URL for the local login flow (got ${config.redirectUri}).\n`,
    );
    process.exit(1);
  }
  const port = Number.parseInt(redirectUrl.port, 10) || 80;

  const authorizeUrl = `${REDDIT_AUTHORIZE_URL}?${new URLSearchParams({
      client_id: config.clientId ?? "",
      response_type: "code",
      state,
      redirect_uri: config.redirectUri,
      duration: "permanent",
      scope: scopes.join(" "),
    }).toString()}`;
  process.stdout.write(
    [
      "1. Open this URL in your browser and authorise the app:",
      authorizeUrl,
      `2. Waiting for the callback on ${config.redirectUri} (5 min timeout)...`,
      "",
    ].join("\n"),
  );

  const code = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://localhost:${port}`);
      if (url.pathname !== redirectUrl.pathname) {
        res.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get("error");
      const returnedState = url.searchParams.get("state");
      const codeParam = url.searchParams.get("code");
      if (error) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(`Authorisation failed: ${error}. You can close this tab.`);
        server.close();
        reject(new Error(`Reddit returned error=${error} (authorisation denied or misconfigured app).`));
        return;
      }
      if (returnedState !== state) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("State mismatch — possible CSRF. Aborting. You can close this tab.");
        server.close();
        reject(new Error("OAuth state mismatch."));
        return;
      }
      if (!codeParam) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("No authorisation code in callback. You can close this tab.");
        server.close();
        reject(new Error("Callback contained no code."));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Authorisation complete. You can close this tab and return to the terminal.");
      server.close();
      resolve(codeParam);
    });
    const timeout = setTimeout(() => {
      server.close();
      reject(new Error("Timed out after 5 minutes waiting for the authorisation callback."));
    }, 5 * 60_000);
    server.listen(port, "127.0.0.1", () => {
      clearTimeout(timeout);
    });
    server.on("close", () => clearTimeout(timeout));
  });

  const exchange = await tokenManager.exchangeAuthorizationCode(code, config.redirectUri);

  // Record the authorised username via /api/v1/me (identity scope is always requested).
  let username: string | undefined;
  try {
    const response = await fetch(`${REDDIT_API_BASE_URL}/api/v1/me`, {
      headers: {
        Authorization: `Bearer ${exchange.accessToken}`,
        "User-Agent": config.userAgent,
      },
    });
    if (response.ok) {
      const me = (await response.json()) as RedditUserData;
      username = me.name;
    }
  } catch {
    // Non-fatal: the token is stored regardless.
  }

  await writeAuthFile(config.authFilePath, {
    version: 1,
    refreshToken: exchange.refreshToken,
    username,
    scope: exchange.scope ?? scopes.join(" "),
    createdAt: new Date().toISOString(),
  });

  process.stdout.write(
    [
      "Authorisation successful.",
      username ? `Logged in as u/${username}.` : null,
      `Refresh token stored at ${config.authFilePath} (permissions 0600).`,
      `Granted scopes: ${exchange.scope ?? scopes.join(" ")}`,
      "Restart the MCP server so it picks up the new token.",
      "",
    ]
      .filter((line): line is string => line !== null)
      .join("\n"),
  );
}

interface DoctorReporter {
  line: (text: string) => void;
  ok: (text: string) => void;
  fail: (text: string) => void;
}

async function doctor(
  config: ReturnType<typeof loadConfig>,
  tokenManager: TokenManager,
): Promise<void> {
  let failures = 0;
  const out = process.stdout;
  const report: DoctorReporter = {
    line: (text) => out.write(`${text}\n`),
    ok: (text) => out.write(`  [ok]   ${text}\n`),
    fail: (text) => {
      failures += 1;
      out.write(`  [FAIL] ${text}\n`);
    },
  };

  report.line("reddit-mcp-server doctor");
  report.line(`  ${describeConfig(config)}`);
  report.line(`  auth file: ${config.authFilePath}`);
  report.line("");

  // Stage 6: report the token store location and required permissions. No key
  // material, principal ids or token values are ever surfaced here.
  report.line("Token store:");
  const tokenDir = expandHome(config.tokenStoreDir);
  try {
    const usersDir = path.join(tokenDir, "users");
    const rootMode = statSync(tokenDir).mode & 0o777;
    const usersMode = statSync(usersDir).mode & 0o777;
    const looseFiles = readdirSync(usersDir).filter(
      (name) =>
        name.endsWith(".json") && (statSync(path.join(usersDir, name)).mode & 0o777) !== 0o600,
    );
    if (rootMode !== 0o700 || usersMode !== 0o700) {
      report.fail(
        `token store directories must be 0700 (${tokenDir}); found ${rootMode.toString(8)}/${usersMode.toString(8)}`,
      );
    } else if (looseFiles.length > 0) {
      // Only the count is printed; record names are principal digests.
      report.fail(`token store record files must be 0600 (${looseFiles.length} loose file(s))`);
    } else {
      report.ok(`directories are 0700 (${tokenDir}); record files are 0600`);
    }
  } catch {
    report.line(`  ${tokenDir} (not created yet; directories 0700, record files 0600)`);
  }
  report.line("");

  report.line("Configuration:");
  if (config.clientId && config.clientSecret) {
    report.ok("REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET present");
  } else {
    report.fail("REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET missing");
  }
  if (config.rateLimitQpm <= 100) {
    report.ok(`rate budget ${config.rateLimitQpm} QPM (ceiling 100)`);
  } else {
    report.fail(`rate budget ${config.rateLimitQpm} QPM exceeds the 100 QPM ceiling`);
  }
  report.line(`  budgets: ${describeBudgets(config.budgets)}`);
  report.line("");

  report.line("Reddit connectivity (app-only token):");
  try {
    // F-09: never echo any part of a token, not even the last 6 characters.
    await tokenManager.getAppToken();
    report.ok("token minted");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    report.fail(message);
    if (message.includes("403") || message.includes("401")) {
      report.line(
        "  HINT: 401/403 at token time usually means wrong client id/secret, or the app no longer has API " +
          "access. Reddit is removing access for unregistered apps from 2027-01-12 — verify your app is " +
          "registered under the Responsible Builder Policy process NOW.",
      );
    }
  }
  report.line("");

  report.line("User authorisation:");
  const hasUser = await tokenManager.hasUserAuth();
  if (!hasUser) {
    report.fail("no refresh token — run `reddit-mcp-cli login` to enable user tools");
  } else {
    try {
      const token = await tokenManager.getUserToken();
      report.ok("user token refreshed");
      const me = await fetch(`${REDDIT_API_BASE_URL}/api/v1/me`, {
        headers: { Authorization: `Bearer ${token}`, "User-Agent": config.userAgent },
      });
      if (me.ok) {
        const data = (await me.json()) as RedditUserData;
        report.ok(`authorised as u/${data.name} (${data.link_karma}/${data.comment_karma} karma)`);
      } else {
        report.fail(`/api/v1/me returned HTTP ${me.status}`);
      }
    } catch (error) {
      report.fail(error instanceof Error ? error.message : String(error));
    }
    const granted = await tokenManager.getGrantedScopes();
    if (granted) {
      report.line(`  granted scopes: ${granted.join(" ")}`);
      const wanted = computeScopesForGates(config.gates);
      const missing = wanted.filter((scope) => !granted.includes(scope));
      if (missing.length > 0) {
        report.fail(`enabled gates need scopes not granted: ${missing.join(", ")} — re-run login`);
      } else {
        report.ok("all scopes required by the enabled gates are granted");
      }
    } else {
      report.line("  granted scopes: unknown (env-provided token) — skipping scope comparison");
    }
    report.line("  HINT: run `reddit-mcp-cli scopes` for the live scope catalogue from /api/v1/scopes.");
  }
  report.line("");

  report.line(
    "Reminder: the Reddit public Data API ends in March 2027 (unregistered apps may lose access from " +
      "2027-01-12). Confirm your app's registration with Reddit's developer team.",
  );

  process.exit(failures === 0 ? 0 : 1);
}

/**
 * Only run the CLI when invoked as a program, not when imported (e.g. by the
 * scope-probe unit test). realpath covers the `reddit-mcp-cli` bin symlink.
 */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((error) => {
    process.stdout.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
