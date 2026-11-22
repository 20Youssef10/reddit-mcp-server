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
 * logout — removes the stored token file.
 */

import http from "node:http";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeScopesForGates, describeConfig, loadConfig } from "./config/index.js";
import {
  REDDIT_API_BASE_URL,
  REDDIT_AUTHORIZE_URL,
  TokenManager,
  deleteAuthFile,
  writeAuthFile,
} from "./reddit/auth.js";
import type { FetchLike } from "./reddit/fetch-like.js";
import type { RedditScopesResponse, RedditUserData } from "./reddit/types.js";
import { describeBudgets } from "./services/budget.js";

type Command = "login" | "doctor" | "scopes" | "logout";

function usage(): never {
  process.stdout.write(
    [
      "reddit-mcp-server CLI",
      "",
      "Usage:",
      "  reddit-mcp-cli login    Authorise the server and store a refresh token (0600 file)",
      "  reddit-mcp-cli doctor   Check configuration, credentials, connectivity, and scopes",
      "  reddit-mcp-cli scopes   Enumerate Reddit OAuth scopes via GET /api/v1/scopes (needs login)",
      "  reddit-mcp-cli logout   Delete the stored refresh token file",
      "",
    ].join("\n"),
  );
  process.exit(1);
}

/** Exported so the command dispatch can be unit-tested with mocked IO. */
export async function main(): Promise<void> {
  const command = process.argv[2] as Command | undefined;
  if (command !== "login" && command !== "doctor" && command !== "scopes" && command !== "logout") {
    usage();
  }

  const config = loadConfig(process.env);

  if (command === "logout") {
    await deleteAuthFile(config.authFilePath);
    process.stdout.write(`Removed token file (${config.authFilePath}).\n`);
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
