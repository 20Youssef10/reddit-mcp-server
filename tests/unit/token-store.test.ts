/**
 * Stage 6 encrypted per-user token store regressions (S4).
 *
 * All filesystem state lives in a throwaway temp dir. No real crypto key,
 * Reddit token or network request is used: the key is freshly generated per
 * file, and revocation is driven through an injected fetch implementation.
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import type { AuthFileRecord } from "../../src/reddit/auth.js";
import { RedditError } from "../../src/reddit/errors.js";
import {
  Keyring,
  type MasterKey,
  decrypt,
  encrypt,
  loadMasterKey,
  rotateKey,
} from "../../src/store/keyring.js";
import {
  FileTokenStore,
  type LinkTokens,
  type TokenRecordV2,
  migrateV1Record,
  principalFileId,
} from "../../src/store/token-store.js";

const KEY_BYTES = randomBytes(32);
const KEY_B64 = KEY_BYTES.toString("base64");
const REFRESH = "super-secret-refresh-token-0123456789";
const PRINCIPAL_A = "https://issuer.example.com|user-a";
const PRINCIPAL_B = "https://issuer.example.com|user-b";

const LINKS: LinkTokens = {
  refreshToken: REFRESH,
  redditUsername: "alice",
  grantedScopes: ["identity", "read"],
};

function makeKey(kid = "k1"): MasterKey {
  return { kid, key: KEY_BYTES };
}

function makeKeyring(kid = "k1"): Keyring {
  return new Keyring(makeKey(kid));
}

let dir: string;
let warnings: string[];
let revocations: Array<{ url: string; init?: RequestInit }>;
let revokeStatus: number;
let revokeFailure: Error | undefined;

function makeStore(
  keyring: Keyring = makeKeyring(),
  overrides: {
    clientId?: string;
    clientSecret?: string;
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  } = {},
): FileTokenStore {
  return new FileTokenStore({
    dir,
    keyring,
    clientId: "clientId" in overrides ? overrides.clientId : "test-client",
    clientSecret: "clientSecret" in overrides ? overrides.clientSecret : "test-client-secret",
    userAgent: "test-agent",
    warn: (message) => warnings.push(message),
    fetchImpl:
      overrides.fetchImpl ??
      (async (url, init) => {
        revocations.push({ url, init });
        if (revokeFailure) throw revokeFailure;
        return new Response(null, { status: revokeStatus });
      }),
  });
}

function recordPath(principalId: string): string {
  return path.join(dir, "users", `${principalFileId(principalId)}.json`);
}

function readRecord(principalId: string): TokenRecordV2 {
  return JSON.parse(fs.readFileSync(recordPath(principalId), "utf8")) as TokenRecordV2;
}

function writeRecord(principalId: string, record: TokenRecordV2): void {
  fs.writeFileSync(recordPath(principalId), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

async function expectGenericAuth(run: () => Promise<unknown>, secret: string): Promise<RedditError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RedditError);
  const error = caught as RedditError;
  expect(error.code).toBe("AUTH_REQUIRED");
  // No stack frames, ciphertext, nonce or key material in the client-facing
  // message; the stack must not carry the secret either.
  expect(error.message).not.toMatch(/at\s+\S+\s+\(/);
  expect(error.message).not.toContain(secret);
  expect(error.stack ?? "").not.toContain(secret);
  return error;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "reddit-token-store-"));
  warnings = [];
  revocations = [];
  revokeStatus = 204;
  revokeFailure = undefined;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("keyring: fail-closed key loading", () => {
  it("loads base64 keys and file keys but never logs key material", async () => {
    const fromEnv = await loadMasterKey({ tokenKey: KEY_B64, tokenKeyId: "kid-env" });
    expect(fromEnv.kid).toBe("kid-env");
    expect(fromEnv.key).toEqual(KEY_BYTES);

    const keyFile = path.join(dir, "master.key");
    fs.writeFileSync(keyFile, KEY_B64, { mode: 0o600 });
    const fromFile = await loadMasterKey({ tokenKeyFile: keyFile });
    expect(fromFile.key).toEqual(KEY_BYTES);
    // Unconfigured kid is a stable, key-derived fingerprint.
    expect(fromFile.kid).toBe(`sha256:${createHash("sha256").update(KEY_BYTES).digest("hex").slice(0, 16)}`);
    expect(warnings.join("\n")).not.toContain(KEY_B64);
  });

  it("rejects a key-file symlink and an unsupported record-version override", async () => {
    const target = path.join(dir, "real.key");
    fs.writeFileSync(target, KEY_B64, { mode: 0o600 });
    const link = path.join(dir, "link.key");
    fs.symlinkSync(target, link);
    await expect(loadMasterKey({ tokenKeyFile: link })).rejects.toThrow(/0600/);
    expect(() => encrypt(REFRESH, PRINCIPAL_A, makeKey(), { version: 1 })).toThrow(
      /version 2/,
    );
  });

  it("fails closed when the key is absent, malformed, or the file is not 0600", async () => {
    await expect(loadMasterKey({})).rejects.toThrow(/token key is required/);
    await expect(loadMasterKey({ tokenKey: "not-base64!!!" })).rejects.toThrow(/32 bytes/);
    await expect(loadMasterKey({ tokenKey: Buffer.from("short").toString("base64") })).rejects.toThrow(
      /32 bytes/,
    );

    const loose = path.join(dir, "loose.key");
    fs.writeFileSync(loose, KEY_B64, { mode: 0o644 });
    await expect(loadMasterKey({ tokenKeyFile: loose })).rejects.toThrow(/0600/);
    await expect(loadMasterKey({ tokenKeyFile: path.join(dir, "missing.key") })).rejects.toThrow(
      /could not be read/,
    );
  });
});

describe("envelope encryption", () => {
  it("never stores the token in plaintext and emits a unique 96-bit nonce per write", () => {
    const key = makeKey();
    const nonces = new Set<string>();
    for (let index = 0; index < 1000; index += 1) {
      const envelope = encrypt(REFRESH, PRINCIPAL_A, key);
      expect(Buffer.from(envelope.nonce, "base64")).toHaveLength(12);
      nonces.add(envelope.nonce);
      expect(envelope.ciphertext).not.toContain(REFRESH);
      expect(JSON.stringify(envelope)).not.toContain(REFRESH);
      expect(decrypt(envelope, PRINCIPAL_A, key)).toBe(REFRESH);
    }
    expect(nonces.size).toBe(1000);
  });

  it("fails closed when the CSPRNG is unavailable or returns a short nonce", () => {
    const key = makeKey();
    expect(() => encrypt(REFRESH, PRINCIPAL_A, key, { rng: () => { throw new Error("no entropy"); } })).toThrow(
      /invalid or could not be verified/,
    );
    expect(() => encrypt(REFRESH, PRINCIPAL_A, key, { rng: () => Buffer.alloc(8) })).toThrow(
      /invalid or could not be verified/,
    );
  });

  it("binds the AAD to both principal and record version", () => {
    const key = makeKey();
    const envelope = encrypt(REFRESH, PRINCIPAL_A, key);
    expect(envelope.aad).toBe(PRINCIPAL_A);
    expect(() => decrypt(envelope, PRINCIPAL_B, key)).toThrow(RedditError);
    expect(() =>
      decrypt({ ...envelope, version: 1 } as unknown as typeof envelope, PRINCIPAL_A, key),
    ).toThrow(RedditError);
  });
});

describe("FileTokenStore records", () => {
  it("writes 0600 files in 0700 directories with no plaintext token", async () => {
    const store = makeStore();
    await store.link(PRINCIPAL_A, LINKS);

    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dir, "users")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(recordPath(PRINCIPAL_A)).mode & 0o777).toBe(0o600);

    const file = fs.readFileSync(recordPath(PRINCIPAL_A), "utf8");
    expect(file).not.toContain(REFRESH);
    const record = readRecord(PRINCIPAL_A);
    expect(record).toMatchObject({
      version: 2,
      alg: "AES-256-GCM",
      kid: "k1",
      aad: PRINCIPAL_A,
      redditUsername: "alice",
      grantedScopes: ["identity", "read"],
      needsRelink: false,
    });
    expect(Buffer.from(record.nonce, "base64")).toHaveLength(12);
    // A stale-write guard uses updatedAt, which must be an ISO timestamp.
    expect(Number.isNaN(Date.parse(record.updatedAt))).toBe(false);
  });

  it("repairs loose directory and file permissions on each write", async () => {
    const store = makeStore();
    await store.link(PRINCIPAL_A, LINKS);
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(path.join(dir, "users"), 0o755);
    fs.chmodSync(recordPath(PRINCIPAL_A), 0o644);

    await store.link(PRINCIPAL_A, LINKS);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dir, "users")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(recordPath(PRINCIPAL_A)).mode & 0o777).toBe(0o600);
  });

  it("returns a generic AUTH_REQUIRED error when ciphertext, nonce or AAD is tampered", async () => {
    const store = makeStore();
    await store.link(PRINCIPAL_A, LINKS);
    const original = readRecord(PRINCIPAL_A);

    const tamperedCiphertext = structuredClone(original);
    const bytes = Buffer.from(tamperedCiphertext.ciphertext, "base64");
    bytes[0] = bytes[0]! ^ 0xff;
    tamperedCiphertext.ciphertext = bytes.toString("base64");
    writeRecord(PRINCIPAL_A, tamperedCiphertext);
    await expectGenericAuth(() => store.get(PRINCIPAL_A), tamperedCiphertext.ciphertext);

    const tamperedNonce = structuredClone(original);
    const nonceBytes = Buffer.from(tamperedNonce.nonce, "base64");
    nonceBytes[0] = nonceBytes[0]! ^ 0xff;
    tamperedNonce.nonce = nonceBytes.toString("base64");
    writeRecord(PRINCIPAL_A, tamperedNonce);
    await expectGenericAuth(() => store.get(PRINCIPAL_A), tamperedNonce.nonce);

    const tamperedAad = structuredClone(original);
    tamperedAad.aad = PRINCIPAL_B;
    writeRecord(PRINCIPAL_A, tamperedAad);
    await expectGenericAuth(() => store.get(PRINCIPAL_A), PRINCIPAL_B);

    // A foreign kid cannot be decrypted with the current keyring either.
    const foreignKid = structuredClone(original);
    foreignKid.kid = "unknown-kid";
    writeRecord(PRINCIPAL_A, foreignKid);
    await expectGenericAuth(() => store.get(PRINCIPAL_A), REFRESH);
  });

  it("makes two principals' records non-interchangeable", async () => {
    const store = makeStore();
    await store.link(PRINCIPAL_A, LINKS);
    const file = fs.readFileSync(recordPath(PRINCIPAL_A), "utf8");
    fs.writeFileSync(recordPath(PRINCIPAL_B), file, { mode: 0o600 });

    await expectGenericAuth(() => store.get(PRINCIPAL_B), REFRESH);
    await expect(store.get(PRINCIPAL_A)).resolves.toMatchObject({ refreshToken: REFRESH });
  });

  it("persists rotated tokens and reuses them from a fresh store instance", async () => {
    const store = makeStore();
    const linked = await store.link(PRINCIPAL_A, LINKS);
    const rotated = await store.rotate(PRINCIPAL_A, "rotated-refresh-token-999");
    expect(rotated.updatedAt).not.toBe(linked.updatedAt);

    const afterRestart = makeStore();
    await expect(afterRestart.get(PRINCIPAL_A)).resolves.toMatchObject({
      refreshToken: "rotated-refresh-token-999",
      redditUsername: "alice",
    });
    expect(fs.readFileSync(recordPath(PRINCIPAL_A), "utf8")).not.toContain(REFRESH);
  });

  it("rejects stale writes via the updatedAt optimistic-concurrency guard", async () => {
    const store = makeStore();
    const linked = await store.link(PRINCIPAL_A, LINKS);
    await store.rotate(PRINCIPAL_A, "new-token");
    await expect(store.link(PRINCIPAL_A, LINKS, linked.updatedAt)).rejects.toThrow(/Stale token record/);
    await expect(store.rotate(PRINCIPAL_A, "another", linked.updatedAt)).rejects.toThrow(
      /Stale token record/,
    );
  });

  it("marks a record as needing relink and exposes metadata-only listings", async () => {
    const store = makeStore();
    await store.link(PRINCIPAL_A, LINKS);
    await store.link(PRINCIPAL_B, { ...LINKS, redditUsername: "bob" });
    await store.markNeedsRelink(PRINCIPAL_A);

    await expect(store.get(PRINCIPAL_A)).resolves.toMatchObject({ needsRelink: true });
    const listed = await store.list();
    expect(listed).toHaveLength(2);
    expect(listed.find((entry) => entry.redditUsername === "alice")).toMatchObject({
      needsRelink: true,
      grantedScopes: ["identity", "read"],
    });
    const rendered = JSON.stringify(listed);
    expect(rendered).not.toContain(REFRESH);
    expect(rendered).not.toContain("ciphertext");
    expect(rendered).not.toContain("nonce");
  });

  it("single-flights concurrent same-principal links without corrupting the record", async () => {
    const store = makeStore();
    await Promise.all(
      Array.from({ length: 25 }, () => store.link(PRINCIPAL_A, LINKS)),
    );
    await expect(store.get(PRINCIPAL_A)).resolves.toMatchObject({
      refreshToken: REFRESH,
      redditUsername: "alice",
    });
    expect(fs.readdirSync(path.join(dir, "users")).filter((name) => name.endsWith(".json"))).toHaveLength(1);
  });

  it("serialises no-op markNeedsRelink/unlink for missing principals", async () => {
    const store = makeStore();
    await expect(store.markNeedsRelink(PRINCIPAL_A)).resolves.toBeUndefined();
    await expect(store.unlink(PRINCIPAL_A)).resolves.toEqual({ removed: false, revoked: false });
  });

  it("deletes a structurally corrupt record locally instead of throwing", async () => {
    const store = makeStore();
    fs.mkdirSync(path.join(dir, "users"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(recordPath(PRINCIPAL_A), "{ not valid JSON", { mode: 0o600 });
    await expect(store.unlink(PRINCIPAL_A)).resolves.toEqual({ removed: true, revoked: false });
    expect(fs.existsSync(recordPath(PRINCIPAL_A))).toBe(false);
  });
});

describe("key rotation", () => {
  it("dual-reads old records and lazily re-encrypts them under the new kid", async () => {
    const storeV1 = makeStore(makeKeyring("v1"));
    await storeV1.link(PRINCIPAL_A, LINKS);
    expect(readRecord(PRINCIPAL_A).kid).toBe("v1");

    const rotated = rotateKey(makeKey("v1"), makeKey("v2"));
    const storeV2 = makeStore(rotated);
    await expect(storeV2.get(PRINCIPAL_A)).resolves.toMatchObject({ refreshToken: REFRESH });
    expect(readRecord(PRINCIPAL_A).kid).toBe("v2");

    // Once re-encrypted, a keyring holding only the new key reads the record.
    const fresh = makeStore(new Keyring(makeKey("v2")));
    await expect(fresh.get(PRINCIPAL_A)).resolves.toMatchObject({ refreshToken: REFRESH });

    // ...but a ring holding only the retired key cannot.
    await expectGenericAuth(() => makeStore(makeKeyring("v1")).get(PRINCIPAL_A), REFRESH);
  });

  it("does not bump updatedAt when a lazy re-encryption happens", async () => {
    const storeV1 = makeStore(makeKeyring("v1"));
    const linked = await storeV1.link(PRINCIPAL_A, LINKS);
    const rotated = rotateKey(makeKey("v1"), makeKey("v2"));
    await makeStore(rotated).get(PRINCIPAL_A);
    expect(readRecord(PRINCIPAL_A).updatedAt).toBe(linked.updatedAt);
  });
});

describe("v1 migration", () => {
  const v1: AuthFileRecord = {
    version: 1,
    refreshToken: "legacy-single-user-token",
    username: "alice",
    scope: "identity read",
    createdAt: "2026-01-01T00:00:00.000Z",
  };

  it("requires an explicit principal and never auto-binds from the v1 username", async () => {
    await expect(migrateV1Record(v1, "")).rejects.toThrow(/explicit --principal/);
    await expect(migrateV1Record(v1, "   ")).rejects.toThrow(/explicit --principal/);
    // Passing the username explicitly is allowed; nothing infers it for us.
    await expect(migrateV1Record(v1, "alice", { keyring: makeKeyring() })).resolves.toMatchObject({
      principalId: "alice",
    });
  });

  it("leaves the source intact by default and never writes plaintext to the v2 record", async () => {
    const source = path.join(dir, "auth.json");
    fs.writeFileSync(source, JSON.stringify(v1), { mode: 0o600 });
    const result = await migrateV1Record(v1, PRINCIPAL_A, {
      keyring: makeKeyring(),
      sourcePath: source,
      now: () => Date.parse("2026-02-02T00:00:00.000Z"),
    });

    expect(result.sourceRenamedTo).toBeUndefined();
    expect(fs.existsSync(source)).toBe(true);
    expect(result.record.aad).toBe(PRINCIPAL_A);
    expect(JSON.stringify(result.record)).not.toContain(v1.refreshToken);
    expect(result.record.grantedScopes).toEqual(["identity", "read"]);
  });

  it("does not claim a rename when the source file is already absent", async () => {
    const result = await migrateV1Record(v1, PRINCIPAL_A, {
      keyring: makeKeyring(),
      sourcePath: path.join(dir, "missing-auth.json"),
      removeSource: true,
    });
    expect(result.sourceRenamedTo).toBeUndefined();
  });

  it("renames the source to .migrated only with removeSource, never deletes it", async () => {
    const source = path.join(dir, "auth.json");
    fs.writeFileSync(source, JSON.stringify(v1), { mode: 0o600 });
    const store = makeStore();
    const result = await store.migrateV1(v1, PRINCIPAL_A, {
      sourcePath: source,
      removeSource: true,
    });

    expect(result.sourceRenamedTo).toBe(`${source}.migrated`);
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.existsSync(`${source}.migrated`)).toBe(true);
    await expect(store.get(PRINCIPAL_A)).resolves.toMatchObject({
      refreshToken: v1.refreshToken,
      redditUsername: "alice",
    });
  });
});

describe("unlink and revocation", () => {
  it("removes the record and calls Reddit's revocation endpoint with HTTP Basic", async () => {
    const store = makeStore();
    await store.link(PRINCIPAL_A, LINKS);
    const result = await store.unlink(PRINCIPAL_A);

    expect(result).toEqual({ removed: true, revoked: true });
    expect(fs.existsSync(recordPath(PRINCIPAL_A))).toBe(false);
    expect(revocations).toHaveLength(1);
    const call = revocations[0]!;
    expect(call.url).toBe("https://www.reddit.com/api/v1/revoke_token");
    expect(call.init?.method).toBe("POST");
    const headers = call.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from("test-client:test-client-secret").toString("base64")}`,
    );
    expect(String(call.init?.body)).toContain("token_type_hint=refresh_token");
    expect(String(call.init?.body)).toContain(encodeURIComponent(REFRESH));
  });

  it("deletes locally even when revocation throws, logging only a secret-free warning", async () => {
    revokeFailure = new Error("network is down");
    const store = makeStore();
    await store.link(PRINCIPAL_A, LINKS);

    await expect(store.unlink(PRINCIPAL_A)).resolves.toEqual({ removed: true, revoked: false });
    expect(fs.existsSync(recordPath(PRINCIPAL_A))).toBe(false);
    expect(warnings).toHaveLength(1);
    for (const secret of [REFRESH, KEY_B64, "test-client-secret"]) {
      expect(warnings.join("\n")).not.toContain(secret);
    }
  });

  it("reports a non-204 revocation as a warning but still removes the record", async () => {
    revokeStatus = 400;
    const store = makeStore();
    await store.link(PRINCIPAL_A, LINKS);
    await expect(store.unlink(PRINCIPAL_A)).resolves.toEqual({ removed: true, revoked: false });
    expect(warnings[0]).toContain("HTTP 400");
    expect(warnings.join("\n")).not.toContain(REFRESH);
  });

  it("skips revocation when credentials are not configured", async () => {
    const store = makeStore(makeKeyring(), { clientId: undefined, clientSecret: undefined });
    await store.link(PRINCIPAL_A, LINKS);
    await expect(store.unlink(PRINCIPAL_A)).resolves.toEqual({ removed: true, revoked: false });
    expect(revocations).toHaveLength(0);
  });
});
