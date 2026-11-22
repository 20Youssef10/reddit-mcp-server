/**
 * Stage 6 CLI surface for the token store (S4): `migrate-auth`, remote
 * `logout`, and the secret-free doctor hint. The dispatcher is driven
 * in-process; network and stdout/stderr are fully stubbed. No real Reddit
 * request, credential file outside the temp dir, or process exit occurs.
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import { writeAuthFile, type AuthFileRecord } from "../../src/reddit/auth.js";
import { Keyring, loadMasterKey } from "../../src/store/keyring.js";
import { FileTokenStore, type LinkTokens } from "../../src/store/token-store.js";

const EXIT_SENTINEL = "__cli_store_exit__";
const PRINCIPAL = "https://issuer.example.com|user-42";
const V1: AuthFileRecord = {
  version: 1,
  refreshToken: "legacy-refresh-token-cli",
  username: "alice",
  scope: "identity read",
  createdAt: "2026-01-01T00:00:00.000Z",
};
const LINKS: LinkTokens = {
  refreshToken: "stored-refresh-token-cli",
  redditUsername: "alice",
  grantedScopes: ["identity", "read"],
};

const ENV_KEYS = [
  "REDDIT_CLIENT_ID",
  "REDDIT_CLIENT_SECRET",
  "REDDIT_USER_AGENT",
  "REDDIT_AUTH_FILE",
  "REDDIT_REFRESH_TOKEN",
  "REDDIT_REDIRECT_URI",
  "MCP_TRANSPORT",
  "MCP_TOKEN_KEY",
  "MCP_TOKEN_KEY_FILE",
  "MCP_TOKEN_KEY_ID",
  "MCP_TOKEN_STORE_DIR",
];

let savedEnv: Record<string, string | undefined>;
let savedArgv: string[];
let printed: string[];
let logged: string[];
let exitCodes: number[];
let fetchCalls: Array<{ url: string; init?: RequestInit }>;
let fetchHandler: (url: string, init?: RequestInit) => Promise<Response>;
let tempDir: string;
let tokenKeyB64: string;

function setCommand(command: string, ...args: string[]): void {
  process.argv = ["node", "reddit-mcp-cli", command, ...args];
}

function text(): string {
  return printed.join("\n");
}

function authFile(): string {
  return path.join(tempDir, "auth.json");
}

function storeDir(): string {
  return path.join(tempDir, "tokens");
}

function recordFile(principalId: string): string {
  return path.join(storeDir(), "users", `${createHash("sha256").update(principalId, "utf8").digest("hex")}.json`);
}

function setBaseEnv(extra: Record<string, string> = {}): string {
  tokenKeyB64 = randomBytes(32).toString("base64");
  Object.assign(process.env, {
    REDDIT_CLIENT_ID: "test-client",
    REDDIT_CLIENT_SECRET: "test-client-secret",
    REDDIT_USER_AGENT: "test-agent",
    REDDIT_REDIRECT_URI: "http://localhost:9876/callback",
    REDDIT_AUTH_FILE: authFile(),
    MCP_TOKEN_KEY: tokenKeyB64,
    MCP_TOKEN_KEY_ID: "k1",
    MCP_TOKEN_STORE_DIR: storeDir(),
    ...extra,
  });
  return tokenKeyB64;
}

async function seedRemoteRecord(principalId: string): Promise<void> {
  const keyring = new Keyring(await loadMasterKey({ tokenKey: tokenKeyB64, tokenKeyId: "k1" }));
  const store = new FileTokenStore({
    dir: storeDir(),
    keyring,
    clientId: "test-client",
    clientSecret: "test-client-secret",
    userAgent: "test-agent",
  });
  await store.link(principalId, LINKS);
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  savedArgv = [...process.argv];
  printed = [];
  logged = [];
  exitCodes = [];
  fetchCalls = [];
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "reddit-mcp-cli-store-"));
  fetchHandler = async (url, init) => {
    fetchCalls.push({ url, init });
    return new Response(null, { status: 204 });
  };

  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => fetchHandler(url, init));
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    printed.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    logged.push(String(chunk));
    return true;
  });
  vi.spyOn(process, "exit").mockImplementation((code?: string | number | null): never => {
    const resolved = code === undefined || code === null ? 0 : Number(code);
    exitCodes.push(Number.isFinite(resolved) ? resolved : 1);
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
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("migrate-auth", () => {
  it("refuses to migrate without an explicit --principal (no auto-binding)", async () => {
    setBaseEnv();
    await writeAuthFile(authFile(), V1);
    setCommand("migrate-auth");

    await expect(main()).rejects.toThrow(EXIT_SENTINEL);
    expect(text()).toContain("migrate-auth requires --principal");
    expect(text()).toContain("never auto-bound");
    expect(exitCodes).toEqual([1]);
    expect(fs.existsSync(recordFile(PRINCIPAL))).toBe(false);
    expect(fs.existsSync(authFile())).toBe(true);
  });

  it("migrates into the encrypted store and leaves the v1 source intact", async () => {
    const key = setBaseEnv();
    await writeAuthFile(authFile(), V1);
    setCommand("migrate-auth", "--principal", PRINCIPAL);

    await main();

    expect(text()).toContain("v1 token migrated into the encrypted per-principal store.");
    expect(text()).toContain("source left intact");
    expect(exitCodes).toEqual([]);
    expect(fs.existsSync(authFile())).toBe(true);
    expect(fs.existsSync(recordFile(PRINCIPAL))).toBe(true);
    const stored = fs.readFileSync(recordFile(PRINCIPAL), "utf8");
    expect(stored).not.toContain(V1.refreshToken);
    // No key material, raw principal id or token in stdout/stderr.
    for (const secret of [key, PRINCIPAL, V1.refreshToken]) {
      expect(text()).not.toContain(secret);
      expect(logged.join("\n")).not.toContain(secret);
    }
  });

  it("renames the source to .migrated when --remove-source is given", async () => {
    setBaseEnv();
    await writeAuthFile(authFile(), V1);
    setCommand("migrate-auth", "--principal", PRINCIPAL, "--remove-source");

    await main();

    expect(text()).toContain("source renamed");
    expect(fs.existsSync(authFile())).toBe(false);
    expect(fs.existsSync(`${authFile()}.migrated`)).toBe(true);
    expect(fs.existsSync(recordFile(PRINCIPAL))).toBe(true);
  });

  it("fails cleanly when there is no v1 auth file to migrate", async () => {
    setBaseEnv();
    setCommand("migrate-auth", "--principal", PRINCIPAL);
    await expect(main()).rejects.toThrow(EXIT_SENTINEL);
    expect(text()).toContain("No v1 auth file found");
    expect(exitCodes).toEqual([1]);
  });
});

describe("logout with an optional remote unlink", () => {
  it("removes the local file without network calls when no principal is given", async () => {
    setBaseEnv({ MCP_TRANSPORT: "http" });
    fs.writeFileSync(authFile(), JSON.stringify(V1), { mode: 0o600 });
    setCommand("logout");

    await main();

    expect(fs.existsSync(authFile())).toBe(false);
    expect(fetchCalls).toHaveLength(0);
    expect(text()).toContain(`Removed token file (${authFile()})`);
  });

  it("unlinks the remote record and attempts revocation in http mode", async () => {
    const key = setBaseEnv({ MCP_TRANSPORT: "http" });
    await seedRemoteRecord(PRINCIPAL);
    fs.writeFileSync(authFile(), JSON.stringify(V1), { mode: 0o600 });
    setCommand("logout", "--principal", PRINCIPAL);

    await main();

    expect(fs.existsSync(recordFile(PRINCIPAL))).toBe(false);
    expect(fs.existsSync(authFile())).toBe(false);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe("https://www.reddit.com/api/v1/revoke_token");
    expect(text()).toContain("Unlinked remote token record");
    for (const secret of [key, LINKS.refreshToken, PRINCIPAL]) {
      expect(text()).not.toContain(secret);
      expect(logged.join("\n")).not.toContain(secret);
    }
  });

  it("still removes the local record when revocation fails", async () => {
    setBaseEnv({ MCP_TRANSPORT: "http" });
    await seedRemoteRecord(PRINCIPAL);
    fs.writeFileSync(authFile(), JSON.stringify(V1), { mode: 0o600 });
    fetchHandler = async () => {
      throw new Error("revocation endpoint offline");
    };
    setCommand("logout", "--principal", PRINCIPAL);

    await main();

    expect(fs.existsSync(recordFile(PRINCIPAL))).toBe(false);
    expect(text()).toContain("local record was removed");
    expect(text()).not.toContain(LINKS.refreshToken);
    expect(logged.join("\n")).not.toContain(LINKS.refreshToken);
  });

  it("skips remote unlink outside http mode but still removes the local file", async () => {
    setBaseEnv();
    await seedRemoteRecord(PRINCIPAL);
    fs.writeFileSync(authFile(), JSON.stringify(V1), { mode: 0o600 });
    setCommand("logout", "--principal", PRINCIPAL);

    await main();

    expect(text()).toContain("remote unlink requires MCP_TRANSPORT=http");
    expect(fs.existsSync(recordFile(PRINCIPAL))).toBe(true);
    expect(fs.existsSync(authFile())).toBe(false);
    expect(fetchCalls).toHaveLength(0);
  });
});

describe("doctor and existing commands", () => {
  it("prints a secret-free token store permission hint", async () => {
    const key = setBaseEnv();
    fetchHandler = async (url) => {
      if (String(url).includes("access_token")) {
        return new Response(JSON.stringify({ access_token: "app-token", expires_in: 3600 }), {
          status: 200,
        });
      }
      return new Response(null, { status: 500 });
    };
    setCommand("doctor");

    await expect(main()).rejects.toThrow(EXIT_SENTINEL);

    expect(text()).toContain("reddit-mcp-server doctor");
    expect(text()).toContain("Token store:");
    expect(text()).toContain("directories 0700");
    expect(text()).toContain(`${storeDir()} (not created yet`);
    expect(text()).not.toContain(key);
    expect(exitCodes).toEqual([1]); // no user refresh token configured
  });

  it("flags loose token store directory permissions", async () => {
    setBaseEnv();
    fs.mkdirSync(path.join(storeDir(), "users"), { recursive: true, mode: 0o755 });
    fs.chmodSync(storeDir(), 0o755);
    fs.chmodSync(path.join(storeDir(), "users"), 0o755);
    fetchHandler = async () =>
      new Response(JSON.stringify({ access_token: "app-token", expires_in: 3600 }), { status: 200 });
    setCommand("doctor");

    await expect(main()).rejects.toThrow(EXIT_SENTINEL);
    expect(text()).toContain("token store directories must be 0700");
  });

  it("flags loose record-file permissions without printing record names", async () => {
    setBaseEnv();
    const usersDir = path.join(storeDir(), "users");
    fs.mkdirSync(usersDir, { recursive: true, mode: 0o700 });
    const record = path.join(usersDir, "record.json");
    fs.writeFileSync(record, "{}", { mode: 0o644 });
    fs.chmodSync(record, 0o644);
    fetchHandler = async () =>
      new Response(JSON.stringify({ access_token: "app-token", expires_in: 3600 }), { status: 200 });
    setCommand("doctor");

    await expect(main()).rejects.toThrow(EXIT_SENTINEL);
    expect(text()).toContain("token store record files must be 0600 (1 loose file(s))");
    expect(text()).not.toContain("record.json");
  });

  it("keeps the existing scopes command working", async () => {
    setBaseEnv({ REDDIT_REFRESH_TOKEN: "env-refresh-token" });
    fetchHandler = async () =>
      new Response(
        JSON.stringify({
          access_token: "user-token",
          expires_in: 3600,
          scopes: { identity: { id: 1, name: "identity", description: "Identity" } },
        }),
        { status: 200 },
      );
    setCommand("scopes");

    await main();

    expect(text()).toContain("scope count: 1");
    expect(text()).toContain("identity\tIdentity");
    expect(exitCodes).toEqual([]);
  });

  it("keeps the unknown-command usage path working", async () => {
    setBaseEnv();
    setCommand("bogus");
    await expect(main()).rejects.toThrow(EXIT_SENTINEL);
    expect(text()).toContain("Usage:");
    expect(text()).toContain("migrate-auth");
    expect(exitCodes).toEqual([1]);
  });
});
