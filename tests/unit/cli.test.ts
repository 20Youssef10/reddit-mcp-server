/**
 * CLI command coverage (Wave 3a / C7).
 *
 * The command dispatcher (`main`) is driven in-process with all external IO
 * replaced: the local OAuth callback server, the network fetch and the
 * credential filesystem. No browser, real credentials or network writes occur.
 * The auth file is real but confined to a throwaway temp directory so the
 * 0600 permission guarantee is exercised for real.
 *
 * `process.exit` is mocked to throw a sentinel: that mirrors a real exit
 * (execution stops at the call) and lets tests assert the chosen exit code.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeScopesForGates, loadConfig } from "../../src/config/index.js";
import { main } from "../../src/cli.js";

const EXIT_SENTINEL = "__cli_process_exit__";

interface MockReq {
  url?: string;
}

interface MockRes {
  writeHead(status: number, headers?: Record<string, string>): MockRes;
  end(body?: string): void;
}

type Callback = (req: MockReq, res: MockRes) => void;

interface TokenMethods {
  getAppToken(): Promise<string>;
  hasUserAuth(): Promise<boolean>;
  getUserToken(): Promise<string>;
  getGrantedScopes(): Promise<string[] | undefined>;
  exchangeAuthorizationCode(
    code: string,
    redirectUri: string,
  ): Promise<{ refreshToken: string; accessToken: string; scope?: string }>;
}

/** Shared state for the hoisted module mocks; reset before every test. */
const harness = vi.hoisted(() => {
  const state: {
    stdout: string[];
    exitCodes: number[];
    statuses: number[];
    callback: Callback | null;
    closeHandler: (() => void) | null;
    tempDir: string;
    token: TokenMethods;
    createServer(handler: Callback): {
      listen(port: number, host: string, cb?: () => void): unknown;
      close(): unknown;
      on(event: string, cb: () => void): unknown;
    };
  } = {
    stdout: [],
    exitCodes: [],
    statuses: [],
    callback: null,
    closeHandler: null,
    tempDir: "",
    token: {
      getAppToken: async () => "app-token-abcdef",
      hasUserAuth: async () => true,
      getUserToken: async () => "user-token-abcdef",
      getGrantedScopes: async () => undefined,
      exchangeAuthorizationCode: async () => ({
        refreshToken: "refresh-token-xyz",
        accessToken: "access-token-xyz",
      }),
    },
    createServer(handler: Callback) {
      state.callback = handler;
      const server = {
        listen(_port: number, _host: string, cb?: () => void) {
          cb?.();
          return server;
        },
        close() {
          state.closeHandler?.();
          return server;
        },
        on(event: string, cb: () => void) {
          if (event === "close") state.closeHandler = cb;
          return server;
        },
      };
      return server;
    },
  };
  return state;
});

// The login callback server is captured instead of binding a real socket.
vi.mock("node:http", () => ({
  default: { createServer: harness.createServer },
  createServer: harness.createServer,
}));

// Replace only TokenManager; constants and the real 0600 auth-file helpers
// (writeAuthFile/deleteAuthFile) are retained so their behaviour is tested.
vi.mock("../../src/reddit/auth.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  class MockTokenManager {
    constructor(_options?: unknown) {}
    getAppToken(): Promise<string> {
      return harness.token.getAppToken();
    }
    hasUserAuth(): Promise<boolean> {
      return harness.token.hasUserAuth();
    }
    getUserToken(): Promise<string> {
      return harness.token.getUserToken();
    }
    getGrantedScopes(): Promise<string[] | undefined> {
      return harness.token.getGrantedScopes();
    }
    exchangeAuthorizationCode(code: string, redirectUri: string) {
      return harness.token.exchangeAuthorizationCode(code, redirectUri);
    }
  }
  return { ...actual, TokenManager: MockTokenManager };
});

const ENV_KEYS = [
  "REDDIT_CLIENT_ID",
  "REDDIT_CLIENT_SECRET",
  "REDDIT_USER_AGENT",
  "REDDIT_AUTH_FILE",
  "REDDIT_REDIRECT_URI",
  "REDDIT_ENABLE_WRITE",
  "REDDIT_ENABLE_INTERACTIONS",
  "REDDIT_ENABLE_MESSAGES",
  "REDDIT_ENABLE_MOD",
  "REDDIT_REFRESH_TOKEN",
  "REDDIT_RATE_LIMIT_QPM",
  "MCP_TRANSPORT",
];

let savedEnv: Record<string, string | undefined>;
let savedArgv: string[];

function resetTokenMethods(): void {
  harness.token.getAppToken = async () => "app-token-abcdef";
  harness.token.hasUserAuth = async () => true;
  harness.token.getUserToken = async () => "user-token-abcdef";
  harness.token.getGrantedScopes = async () => undefined;
  harness.token.exchangeAuthorizationCode = async () => ({
    refreshToken: "refresh-token-xyz",
    accessToken: "access-token-xyz",
  });
}

function setCommand(command: string): void {
  process.argv = ["node", "reddit-mcp-cli", command];
}

function withCredentials(extra: Record<string, string> = {}): void {
  Object.assign(process.env, {
    REDDIT_CLIENT_ID: "test-client",
    REDDIT_CLIENT_SECRET: "test-secret",
    REDDIT_USER_AGENT: "test-agent",
    REDDIT_REDIRECT_URI: "http://localhost:9876/callback",
    REDDIT_AUTH_FILE: path.join(harness.tempDir, "auth.json"),
    ...extra,
  });
}

function printed(): string {
  return harness.stdout.join("\n");
}

function authFile(): string {
  return path.join(harness.tempDir, "auth.json");
}

/** Stub the network with a single JSON response (no real fetch occurs). */
function stubFetch(payload: unknown, status = 200): void {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(payload), { status }));
}

/** Start `login` and return its pending run plus the generated CSRF state. */
function beginLogin(): { run: Promise<void>; state: string } {
  const run = main();
  const match = /[?&]state=([0-9a-f]{48})/.exec(printed());
  expect(match).not.toBeNull();
  expect(harness.callback).not.toBeNull();
  return { run, state: match![1]! };
}

/** Drive the captured OAuth callback handler with a request URL. */
function callback(url?: string): void {
  const res: MockRes = {
    writeHead: (status: number) => {
      harness.statuses.push(status);
      return res;
    },
    end: () => {},
  };
  harness.callback!({ url }, res);
}

describe("CLI commands (mocked IO)", () => {
  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    savedArgv = [...process.argv];
    process.argv = ["node", "reddit-mcp-cli"];
    harness.stdout.length = 0;
    harness.exitCodes.length = 0;
    harness.statuses.length = 0;
    harness.callback = null;
    harness.closeHandler = null;
    resetTokenMethods();
    harness.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "reddit-mcp-cli-"));

    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      harness.stdout.push(String(chunk));
      return true;
    });
    vi.spyOn(process, "exit").mockImplementation((code?: string | number | null): never => {
      const resolved = code === undefined || code === null ? 0 : Number(code);
      harness.exitCodes.push(Number.isFinite(resolved) ? resolved : 1);
      throw new Error(EXIT_SENTINEL);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.argv = savedArgv;
    if (harness.tempDir) fs.rmSync(harness.tempDir, { recursive: true, force: true });
  });

  describe("dispatch", () => {
    it("prints usage and exits for an unknown command", async () => {
      setCommand("bogus");
      await expect(main()).rejects.toThrow(EXIT_SENTINEL);
      expect(printed()).toContain("Usage:");
      expect(printed()).toContain("reddit-mcp-cli doctor");
      expect(harness.exitCodes).toEqual([1]);
    });

    it("fails fast when client credentials are absent", async () => {
      setCommand("doctor");
      await expect(main()).rejects.toThrow(EXIT_SENTINEL);
      expect(printed()).toContain("Missing REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET");
      expect(harness.exitCodes).toEqual([1]);
    });
  });

  describe("doctor", () => {
    it("reports a valid app/user token, granted scopes and the live budget summary", async () => {
      withCredentials();
      setCommand("doctor");
      const config = loadConfig(process.env);
      harness.token.getGrantedScopes = async () => computeScopesForGates(config.gates);
      stubFetch({ name: "testuser", link_karma: 10, comment_karma: 20 });

      await expect(main()).rejects.toThrow(EXIT_SENTINEL);

      const text = printed();
      expect(text).toContain("reddit-mcp-server doctor");
      expect(text).toContain("token minted");
      expect(text).not.toContain("abcdef"); // F-09: no partial token echo
      expect(text).not.toContain("app-token-");
      expect(text).toContain("user token refreshed");
      expect(text).toContain("authorised as u/testuser (10/20 karma)");
      expect(text).toContain("all scopes required by the enabled gates are granted");
      expect(text).toContain(
        "budgets: listings<=100 comments<=100@depth10 body<=500c out<=32768B",
      );
      expect(harness.exitCodes).toEqual([0]);
    });

    it("fails with Responsible Builder guidance when the app token is rejected (403)", async () => {
      withCredentials();
      setCommand("doctor");
      harness.token.getAppToken = async () => {
        throw new Error("Reddit rejected the OAuth credentials (HTTP 403)");
      };
      harness.token.hasUserAuth = async () => false;

      await expect(main()).rejects.toThrow(EXIT_SENTINEL);

      const text = printed();
      expect(text).toContain("[FAIL] Reddit rejected the OAuth credentials (HTTP 403)");
      expect(text).toContain("Responsible Builder Policy");
      expect(text).toContain("budgets:"); // summary is emitted on failure too
      expect(harness.exitCodes).toEqual([1]);
    });

    it("handles a 401 app-token rejection and a non-Error failure message", async () => {
      withCredentials();
      setCommand("doctor");
      harness.token.getAppToken = async () => {
        throw new Error("HTTP 401");
      };
      harness.token.hasUserAuth = async () => false;

      await expect(main()).rejects.toThrow(EXIT_SENTINEL);
      expect(printed()).toContain("HINT: 401/403 at token time");
      expect(harness.exitCodes).toEqual([1]);

      harness.stdout.length = 0;
      harness.exitCodes.length = 0;
      harness.token.getAppToken = async () => {
        throw "token service down";
      };
      await expect(main()).rejects.toThrow(EXIT_SENTINEL);
      expect(printed()).toContain("[FAIL] token service down");
      expect(harness.exitCodes).toEqual([1]);
    });

    it("reports /api/v1/me failures and an env-provided token with unknown scopes", async () => {
      withCredentials();
      setCommand("doctor");
      stubFetch({}, 401);
      harness.token.getGrantedScopes = async () => undefined;

      await expect(main()).rejects.toThrow(EXIT_SENTINEL);

      const text = printed();
      expect(text).toContain("/api/v1/me returned HTTP 401");
      expect(text).toContain("granted scopes: unknown (env-provided token)");
      expect(harness.exitCodes).toEqual([1]);
    });

    it("flags enabled gates whose required scopes were not granted", async () => {
      withCredentials({ REDDIT_ENABLE_WRITE: "true" });
      setCommand("doctor");
      stubFetch({ name: "testuser", link_karma: 1, comment_karma: 2 });
      harness.token.getGrantedScopes = async () => ["identity", "read"];

      await expect(main()).rejects.toThrow(EXIT_SENTINEL);

      expect(printed()).toContain("enabled gates need scopes not granted:");
      expect(printed()).toContain("submit — re-run login");
      expect(harness.exitCodes).toEqual([1]);
    });

    it("surfaces a non-Error user-token failure", async () => {
      withCredentials();
      setCommand("doctor");
      harness.token.getUserToken = async () => {
        throw "refresh failed";
      };

      await expect(main()).rejects.toThrow(EXIT_SENTINEL);
      expect(printed()).toContain("[FAIL] refresh failed");
      expect(harness.exitCodes).toEqual([1]);
    });
  });

  describe("logout", () => {
    it("removes the stored token file and is idempotent", async () => {
      fs.writeFileSync(authFile(), JSON.stringify({ version: 1, refreshToken: "stored-token" }), {
        mode: 0o600,
      });
      // logout needs no credentials — it returns before the credential check.
      process.env.REDDIT_AUTH_FILE = authFile();
      setCommand("logout");
      expect(fs.existsSync(authFile())).toBe(true);

      await main();
      expect(fs.existsSync(authFile())).toBe(false);
      expect(printed()).toContain(`Removed token file (${authFile()})`);

      // A second logout is a no-op (fs.rm with force:true), not an error.
      await main();
      expect(fs.existsSync(authFile())).toBe(false);
      expect(harness.exitCodes).toEqual([]);
    });
  });

  describe("scopes", () => {
    it("prints the live catalogue with a user token", async () => {
      withCredentials();
      setCommand("scopes");
      harness.token.getUserToken = async () => "user-token-abcdef";
      stubFetch({ scopes: { identity: { id: 1, name: "identity", description: "Identity" } } });

      await main();

      expect(printed()).toContain("scope count: 1");
      expect(printed()).toContain("identity\tIdentity");
      expect(harness.exitCodes).toEqual([]);
    });

    it("fails when no user authorisation is configured", async () => {
      withCredentials();
      setCommand("scopes");
      harness.token.hasUserAuth = async () => false;

      await expect(main()).rejects.toThrow(EXIT_SENTINEL);
      expect(printed()).toContain("No user authorisation is configured");
      expect(harness.exitCodes).toEqual([1]);
    });

    it("reports non-Error probe failures with a recovery hint", async () => {
      withCredentials();
      setCommand("scopes");
      harness.token.getUserToken = async () => {
        throw "probe failed";
      };

      await expect(main()).rejects.toThrow(EXIT_SENTINEL);
      expect(printed()).toContain("Scope probe failed: probe failed");
      expect(printed()).toContain("HINT: run `npm run doctor`");
      expect(harness.exitCodes).toEqual([1]);
    });
  });

  describe("login", () => {
    it("computes scopes from gates and stores the token in a 0600 file", async () => {
      withCredentials({
        REDDIT_ENABLE_WRITE: "true",
        REDDIT_ENABLE_INTERACTIONS: "true",
        REDDIT_ENABLE_MOD: "true",
      });
      setCommand("login");
      stubFetch({ name: "testuser" });

      const { run, state } = beginLogin();
      callback(`/callback?code=auth-code-123&state=${state}`);
      await run;

      const config = loadConfig(process.env);
      const expectedScopes = computeScopesForGates(config.gates);
      const authorizeLine = printed()
        .split("\n")
        .find((line) => line.startsWith("https://www.reddit.com/api/v1/authorize"));
      expect(authorizeLine).toBeDefined();
      const authorizeUrl = new URL(authorizeLine!);
      expect(authorizeUrl.searchParams.get("scope")).toBe(expectedScopes.join(" "));
      expect(authorizeUrl.searchParams.get("duration")).toBe("permanent");
      expect(authorizeUrl.searchParams.get("response_type")).toBe("code");
      expect(authorizeUrl.searchParams.get("state")).toBe(state);

      // Least privilege is derived from the enabled gates.
      for (const scope of ["submit", "vote", "modposts", "identity", "read"]) {
        expect(expectedScopes).toContain(scope);
      }

      expect(fs.existsSync(authFile())).toBe(true);
      expect(fs.statSync(authFile()).mode & 0o777).toBe(0o600);
      const record = JSON.parse(fs.readFileSync(authFile(), "utf8")) as {
        version: number;
        refreshToken: string;
        username?: string;
        scope?: string;
      };
      expect(record).toMatchObject({
        version: 1,
        refreshToken: "refresh-token-xyz",
        username: "testuser",
        scope: expectedScopes.join(" "),
      });

      const text = printed();
      expect(text).toContain("Authorisation successful.");
      expect(text).toContain("Logged in as u/testuser.");
      expect(text).toContain("(permissions 0600)");
      expect(text).toContain(`Granted scopes: ${expectedScopes.join(" ")}`);
      expect(harness.exitCodes).toEqual([]);
    });

    it("defaults the callback port to 80 when the redirect URI has no port", async () => {
      withCredentials({ REDDIT_REDIRECT_URI: "http://localhost/callback" });
      setCommand("login");
      stubFetch({}, 401); // identity lookup is non-fatal

      const { run, state } = beginLogin();
      callback(`/callback?code=auth-code&state=${state}`);
      await run;

      expect(printed()).toContain("Waiting for the callback on http://localhost/callback");
      expect(printed()).not.toContain("Logged in as u/");
      expect(fs.existsSync(authFile())).toBe(true);
      expect(harness.exitCodes).toEqual([]);
    });

    it("rejects a non-localhost redirect URI", async () => {
      withCredentials({ REDDIT_REDIRECT_URI: "https://example.com/callback" });
      setCommand("login");

      await expect(main()).rejects.toThrow(EXIT_SENTINEL);
      expect(printed()).toContain("REDDIT_REDIRECT_URI must be an http://localhost URL");
      expect(harness.exitCodes).toEqual([1]);
      expect(fs.existsSync(authFile())).toBe(false);
    });

    it("ignores callbacks on the wrong path (including a missing URL)", async () => {
      withCredentials();
      setCommand("login");
      stubFetch({}, 401);

      const { run, state } = beginLogin();
      callback(); // req.url undefined -> "/" -> 404
      callback(`/wrong?code=x&state=${state}`);
      expect(harness.statuses).toEqual([404, 404]);

      // A later valid callback still completes the flow.
      callback(`/callback?code=auth-code&state=${state}`);
      await run;
      expect(harness.statuses).toContain(200);
    });

    it("rejects a callback that carries an authorisation error", async () => {
      withCredentials();
      setCommand("login");

      const { run } = beginLogin();
      callback("/callback?error=access_denied&state=whatever");
      await expect(run).rejects.toThrow(/access_denied/);
      expect(harness.statuses).toEqual([200]);
      expect(fs.existsSync(authFile())).toBe(false);
    });

    it("rejects a state-mismatched callback without writing a token file", async () => {
      withCredentials();
      setCommand("login");

      const { run, state } = beginLogin();
      callback(`/callback?code=auth-code&state=${state}x`);
      await expect(run).rejects.toThrow("OAuth state mismatch.");
      expect(harness.statuses).toEqual([400]);
      expect(fs.existsSync(authFile())).toBe(false);
    });

    it("rejects a callback with no authorisation code", async () => {
      withCredentials();
      setCommand("login");

      const { run, state } = beginLogin();
      callback(`/callback?state=${state}`);
      await expect(run).rejects.toThrow("Callback contained no code.");
      expect(harness.statuses).toEqual([400]);
      expect(fs.existsSync(authFile())).toBe(false);
    });
  });
});
