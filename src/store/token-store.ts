/**
 * Stage 6 — encrypted per-user token store.
 *
 * Layout (all under MCP_TOKEN_STORE_DIR):
 *   <dir>/              0700
 *   <dir>/users/        0700
 *   <dir>/users/<sha256(principalId)>.json   0600
 *
 * Only the refresh token is encrypted. Public metadata (username, granted
 * scopes, timestamps, kid) lives in the record so `list()` never needs to
 * decrypt and can never return a secret. The record's `aad` field stores the
 * principal id verbatim (required by the record contract; readable only by
 * the 0700/0600 owner); the GCM AAD additionally binds the record version so
 * neither the identity nor the schema can be swapped (see keyring.ts).
 */

import { createHash, randomBytes } from "node:crypto";
import { promises as fs, type Dirent } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { type AuthFileRecord, expandHome, readAuthFile } from "../reddit/auth.js";
import { RedditError } from "../reddit/errors.js";
import type { FetchLike } from "../reddit/fetch-like.js";
import {
  type EncryptedEnvelope,
  Keyring,
  type MasterKey,
  decrypt,
  encrypt,
  makeAuthRequiredError,
  TOKEN_ALG,
  TOKEN_RECORD_VERSION,
} from "./keyring.js";

/** Verified in the Stage 6 spike: Reddit's RFC 7009 revocation endpoint. */
export const REDDIT_REVOKE_URL = "https://www.reddit.com/api/v1/revoke_token";

export interface LinkTokens {
  refreshToken: string;
  redditUsername: string;
  grantedScopes: string[];
}

/** Decrypted view returned by `get` (internal use — carries the secret). */
export interface StoredToken extends LinkTokens {
  linkedAt: string;
  needsRelink: boolean;
  createdAt: string;
  updatedAt: string;
  kid: string;
}

/** Metadata-only projection returned by `list` — never contains a token. */
export interface TokenMetadata {
  principalHash: string;
  redditUsername: string;
  grantedScopes: string[];
  linkedAt: string;
  createdAt: string;
  updatedAt: string;
  needsRelink: boolean;
  kid: string;
}

export interface UnlinkResult {
  /** Whether a local record existed and was removed. */
  removed: boolean;
  /** Whether Reddit confirmed revocation (204). `false` never blocks deletion. */
  revoked: boolean;
}

export interface UserTokenStore {
  get(principalId: string): Promise<StoredToken>;
  link(principalId: string, tokens: LinkTokens, expectedUpdatedAt?: string): Promise<StoredToken>;
  rotate(principalId: string, newRefreshToken: string, expectedUpdatedAt?: string): Promise<StoredToken>;
  unlink(principalId: string): Promise<UnlinkResult>;
  markNeedsRelink(principalId: string): Promise<StoredToken | undefined>;
  list(): Promise<TokenMetadata[]>;
}

/** On-disk v2 record. `aad === principalId`; only `ciphertext` is secret. */
export interface TokenRecordV2 extends EncryptedEnvelope {
  createdAt: string;
  updatedAt: string;
  redditUsername: string;
  grantedScopes: string[];
  linkedAt: string;
  needsRelink?: boolean;
}

interface TokenPayload extends LinkTokens {
  linkedAt: string;
}

export interface FileTokenStoreOptions {
  dir: string;
  keyring: Keyring;
  clientId?: string;
  clientSecret?: string;
  userAgent?: string;
  now?: () => number;
  /** HTTP seam — production passes the global fetch. */
  fetchImpl?: FetchLike;
  revokeUrl?: string;
  /** Secret-free warning sink (defaults to stderr). */
  warn?: (message: string) => void;
}

function validationError(message: string): RedditError {
  return new RedditError({ code: "VALIDATION", message });
}

/**
 * Stable, non-reversible file name. The raw principal id (possibly an email)
 * is never used as a path component. (The record contract stores it in `aad`
 * for explicit ownership checks; file access is restricted to the owner.)
 */
export function principalFileId(principalId: string): string {
  if (typeof principalId !== "string" || principalId.trim().length === 0) {
    throw makeAuthRequiredError();
  }
  return createHash("sha256").update(principalId, "utf8").digest("hex");
}

function nowIso(now: () => number): string {
  return new Date(now()).toISOString();
}

function requireTokens(tokens: LinkTokens): void {
  if (
    !tokens ||
    typeof tokens.refreshToken !== "string" ||
    tokens.refreshToken.length === 0 ||
    typeof tokens.redditUsername !== "string" ||
    !Array.isArray(tokens.grantedScopes) ||
    !tokens.grantedScopes.every((scope) => typeof scope === "string")
  ) {
    throw validationError("Invalid link payload: refresh token, username and scopes are required.");
  }
}

/**
 * File-backed implementation with atomic writes, per-principal single-flight,
 * optimistic concurrency (updatedAt), dual-read key rotation and lazy
 * re-encryption of records written under a retired `kid`.
 */
export class FileTokenStore implements UserTokenStore {
  private keyringInternal: Keyring;
  private readonly rootDir: string;
  private readonly usersDir: string;
  private readonly now: () => number;
  private readonly clientId?: string;
  private readonly clientSecret?: string;
  private readonly userAgent: string;
  private readonly fetchImpl: FetchLike;
  private readonly revokeUrl: string;
  private readonly warn: (message: string) => void;
  /** One promise chain per principal: no two operations interleave. */
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(options: FileTokenStoreOptions) {
    if (!options || !options.keyring) throw validationError("A keyring is required.");
    const root = expandHome(options.dir);
    if (!root || root.length === 0) throw validationError("A token store directory is required.");
    this.rootDir = root;
    this.usersDir = path.join(root, "users");
    this.keyringInternal = options.keyring;
    this.now = options.now ?? Date.now;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.userAgent = options.userAgent ?? "reddit-mcp-server";
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.revokeUrl = options.revokeUrl ?? REDDIT_REVOKE_URL;
    this.warn = options.warn ?? ((message) => process.stderr.write(`[warn] ${message}\n`));
  }

  /** Read-only view of the current keyring (used by the migration helper). */
  get keyring(): Keyring {
    return this.keyringInternal;
  }

  /** Swap in a rotated keyring; old kids remain readable for dual-read. */
  rotateKey(next: MasterKey | Keyring): void {
    this.keyringInternal = next instanceof Keyring ? next : this.keyringInternal.rotate(next);
  }

  private recordPath(principalId: string): string {
    return path.join(this.usersDir, `${principalFileId(principalId)}.json`);
  }

  private async ensureDirs(): Promise<void> {
    await fs.mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.rootDir, 0o700);
    await fs.mkdir(this.usersDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.usersDir, 0o700);
  }

  /** temp file (same dir) -> fsync -> rename -> fsync dir. Never a partial record. */
  private async writeAtomic(principalId: string, record: TokenRecordV2): Promise<void> {
    await this.ensureDirs();
    const target = this.recordPath(principalId);
    const temp = path.join(
      this.usersDir,
      `.${path.basename(target)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    let handle: FileHandle | undefined;
    try {
      handle = await fs.open(temp, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
      await handle.chmod(0o600);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temp, target);
      await fs.chmod(target, 0o600);
      const dir = await fs.open(this.usersDir, "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async readRecord(principalId: string): Promise<TokenRecordV2 | undefined> {
    let raw: string;
    try {
      raw = await fs.readFile(this.recordPath(principalId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw makeAuthRequiredError();
    }
    let parsed: TokenRecordV2;
    try {
      parsed = JSON.parse(raw) as TokenRecordV2;
    } catch {
      throw makeAuthRequiredError();
    }
    if (
      !parsed ||
      parsed.version !== TOKEN_RECORD_VERSION ||
      parsed.alg !== TOKEN_ALG ||
      parsed.aad !== principalId ||
      typeof parsed.kid !== "string" ||
      typeof parsed.nonce !== "string" ||
      typeof parsed.ciphertext !== "string" ||
      typeof parsed.redditUsername !== "string" ||
      !Array.isArray(parsed.grantedScopes) ||
      typeof parsed.linkedAt !== "string" ||
      typeof parsed.updatedAt !== "string" ||
      typeof parsed.createdAt !== "string"
    ) {
      throw makeAuthRequiredError();
    }
    return parsed;
  }

  private decryptPayload(record: TokenRecordV2, principalId: string): TokenPayload {
    let payload: TokenPayload;
    try {
      payload = JSON.parse(decrypt(record, principalId, this.keyring)) as TokenPayload;
    } catch {
      // Normalise *every* parse/decrypt failure to the same generic error.
      throw makeAuthRequiredError();
    }
    if (
      !payload ||
      typeof payload.refreshToken !== "string" ||
      payload.refreshToken.length === 0 ||
      typeof payload.redditUsername !== "string" ||
      !Array.isArray(payload.grantedScopes) ||
      typeof payload.linkedAt !== "string"
    ) {
      throw makeAuthRequiredError();
    }
    return payload;
  }

  /** Serialise same-principal operations (single-flight, no read-modify-write race). */
  private async serialize<T>(principalId: string, task: () => Promise<T>): Promise<T> {
    const prior = this.inflight.get(principalId) ?? Promise.resolve();
    const run = prior.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.inflight.set(principalId, tail);
    try {
      return await run;
    } finally {
      if (this.inflight.get(principalId) === tail) this.inflight.delete(principalId);
    }
  }

  private checkConcurrency(existing: TokenRecordV2 | undefined, expected?: string): void {
    if (expected === undefined) return;
    if (!existing || existing.updatedAt !== expected) {
      throw validationError("Stale token record (updatedAt mismatch); re-read and retry.");
    }
  }

  async get(principalId: string): Promise<StoredToken> {
    return this.serialize(principalId, async () => {
      const record = await this.readRecord(principalId);
      if (!record) throw makeAuthRequiredError();
      const payload = this.decryptPayload(record, principalId);

      // Dual-read + lazy re-encrypt: an old `kid` is readable via the retired
      // key, then rewritten under the active key WITHOUT bumping updatedAt
      // (rotation is not a data change and must not invalidate stale-write
      // checks made against the logical record version).
      if (record.kid !== this.keyring.active.kid) {
        const rewrapped = this.buildRecord(principalId, payload, record, this.now, record.updatedAt);
        await this.writeAtomic(principalId, rewrapped);
        record.kid = rewrapped.kid;
      }
      return this.toStoredToken(principalId, record, payload);
    });
  }

  private buildRecord(
    principalId: string,
    payload: TokenPayload,
    existing: TokenRecordV2 | undefined,
    now: () => number,
    updatedAt = nowIso(now),
  ): TokenRecordV2 {
    const envelope = encrypt(JSON.stringify(payload), principalId, this.keyring.active);
    return {
      ...envelope,
      createdAt: existing?.createdAt ?? updatedAt,
      updatedAt,
      linkedAt: payload.linkedAt,
      redditUsername: payload.redditUsername,
      grantedScopes: [...payload.grantedScopes],
      needsRelink: existing?.needsRelink ?? false,
    };
  }

  private toStoredToken(principalId: string, record: TokenRecordV2, payload: TokenPayload): StoredToken {
    return {
      refreshToken: payload.refreshToken,
      redditUsername: payload.redditUsername,
      grantedScopes: [...payload.grantedScopes],
      linkedAt: payload.linkedAt,
      needsRelink: record.needsRelink === true,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      kid: record.kid,
    };
  }

  async link(
    principalId: string,
    tokens: LinkTokens,
    expectedUpdatedAt?: string,
  ): Promise<StoredToken> {
    requireTokens(tokens);
    return this.serialize(principalId, async () => {
      const existing = await this.readRecord(principalId);
      this.checkConcurrency(existing, expectedUpdatedAt);
      const linkedAt = nowIso(this.now);
      const payload: TokenPayload = {
        refreshToken: tokens.refreshToken,
        redditUsername: tokens.redditUsername,
        grantedScopes: [...tokens.grantedScopes],
        linkedAt,
      };
      const record = this.buildRecord(principalId, payload, existing, this.now, linkedAt);
      record.needsRelink = false;
      await this.writeAtomic(principalId, record);
      return this.toStoredToken(principalId, record, payload);
    });
  }

  async rotate(
    principalId: string,
    newRefreshToken: string,
    expectedUpdatedAt?: string,
  ): Promise<StoredToken> {
    if (typeof newRefreshToken !== "string" || newRefreshToken.length === 0) {
      throw validationError("Invalid rotated refresh token.");
    }
    return this.serialize(principalId, async () => {
      const record = await this.readRecord(principalId);
      if (!record) throw makeAuthRequiredError();
      this.checkConcurrency(record, expectedUpdatedAt);
      const payload = this.decryptPayload(record, principalId);
      payload.refreshToken = newRefreshToken;
      const rewritten = this.buildRecord(principalId, payload, record, this.now);
      await this.writeAtomic(principalId, rewritten);
      return this.toStoredToken(principalId, rewritten, payload);
    });
  }

  async markNeedsRelink(principalId: string): Promise<StoredToken | undefined> {
    return this.serialize(principalId, async () => {
      const record = await this.readRecord(principalId);
      if (!record) return undefined;
      const payload = this.decryptPayload(record, principalId);
      record.needsRelink = true;
      record.updatedAt = nowIso(this.now);
      const rewritten = this.buildRecord(principalId, payload, record, this.now, record.updatedAt);
      rewritten.needsRelink = true;
      await this.writeAtomic(principalId, rewritten);
      return this.toStoredToken(principalId, rewritten, payload);
    });
  }

  async unlink(principalId: string): Promise<UnlinkResult> {
    return this.serialize(principalId, async () => {
      // Best effort: even a STRUCTURALLY corrupt record (bad JSON/version/aad)
      // must still be deleted locally. Never let a validator failure block the
      // cleanup path.
      let record: TokenRecordV2 | undefined;
      try {
        record = await this.readRecord(principalId);
      } catch {
        record = undefined;
      }
      const target = this.recordPath(principalId);
      let token: string | undefined;
      if (record) {
        try {
          token = this.decryptPayload(record, principalId).refreshToken;
        } catch {
          token = undefined;
        }
      }
      let existed = false;
      try {
        await fs.stat(target);
        existed = true;
      } catch {
        // Missing/unreadable target: nothing to report as removed.
      }
      let removed = false;
      try {
        await fs.rm(target, { force: true });
        removed = existed;
      } catch {
        // Local deletion is best-effort too; revocation still must not throw.
      }
      const revoked = token ? await this.revoke(token) : false;
      return { removed, revoked };
    });
  }

  /** HTTP Basic RFC 7009 revocation. Failure is loud but never blocking. */
  private async revoke(refreshToken: string): Promise<boolean> {
    if (!this.clientId || !this.clientSecret) return false;
    const credentials = Buffer.from(`${this.clientId}:${this.clientSecret}`, "utf8").toString("base64");
    const body = new URLSearchParams({
      token: refreshToken,
      token_type_hint: "refresh_token",
    }).toString();
    try {
      const response = await this.fetchImpl(this.revokeUrl, {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": this.userAgent,
        },
        body,
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status === 204) return true;
      this.warn(
        `Reddit token revocation returned HTTP ${response.status}; the local record was removed.`,
      );
      return false;
    } catch {
      this.warn(
        "Reddit token revocation was unavailable; the local record was removed. " +
          "Revoke the refresh token from Reddit if it must be invalidated immediately.",
      );
      return false;
    }
  }

  async list(): Promise<TokenMetadata[]> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(this.usersDir, { withFileTypes: true, encoding: "utf8" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw makeAuthRequiredError();
    }
    const result: TokenMetadata[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const raw = await fs.readFile(path.join(this.usersDir, entry.name), "utf8");
        const record = JSON.parse(raw) as TokenRecordV2;
        if (
          record.version !== TOKEN_RECORD_VERSION ||
          record.alg !== TOKEN_ALG ||
          typeof record.aad !== "string" ||
          typeof record.redditUsername !== "string" ||
          !Array.isArray(record.grantedScopes)
        ) {
          continue;
        }
        // Metadata only: no nonce, ciphertext, AAD or refresh token.
        result.push({
          principalHash: path.basename(entry.name, ".json"),
          redditUsername: record.redditUsername,
          grantedScopes: [...record.grantedScopes],
          linkedAt: record.linkedAt,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          needsRelink: record.needsRelink === true,
          kid: record.kid,
        });
      } catch {
        // Skip unreadable/malformed records; never leak their contents.
        continue;
      }
    }
    return result.sort((a, b) => a.principalHash.localeCompare(b.principalHash));
  }

  /** Store-scoped wrapper around the explicit v1 migration helper. */
  async migrateV1(
    record: AuthFileRecord,
    principalId: string,
    options: { sourcePath?: string; removeSource?: boolean } = {},
  ): Promise<MigrateV1Result> {
    return migrateV1Record(record, principalId, {
      store: this,
      keyring: this.keyring,
      sourcePath: options.sourcePath,
      removeSource: options.removeSource,
    });
  }
}

export interface MigrateV1Options {
  /** When supplied, the refresh token is written through this store. */
  store?: UserTokenStore;
  /** Required when no store is supplied, to build the v2 envelope. */
  keyring?: Keyring;
  /** Path of the v1 auth file (only used with `removeSource`). */
  sourcePath?: string;
  /** Rename the source to `<path>.migrated`. Default: leave it untouched. */
  removeSource?: boolean;
  now?: () => number;
}

export interface MigrateV1Result {
  principalId: string;
  /** The v2 record that was built (secret material is inside `ciphertext`). */
  record: TokenRecordV2;
  sourceRenamedTo?: string;
  sourceRemoved: boolean;
}

/**
 * Explicit v1 -> v2 migration. The principal id MUST be supplied by a caller
 * that has already authenticated it: there is deliberately no path that binds
 * a single-user v1 token to a principal inferred from the username/env, which
 * would be a privilege-escalation footgun. The source file is left intact
 * unless `removeSource` is set, in which case it is RENAMED to `.migrated`
 * (never silently deleted).
 */
export async function migrateV1Record(
  authFileRecord: AuthFileRecord,
  principalId: string,
  options: MigrateV1Options = {},
): Promise<MigrateV1Result> {
  if (typeof principalId !== "string" || principalId.trim().length === 0) {
    throw validationError(
      "migrate-auth requires an explicit --principal id; a v1 token is never auto-bound.",
    );
  }
  if (
    !authFileRecord ||
    authFileRecord.version !== 1 ||
    typeof authFileRecord.refreshToken !== "string" ||
    authFileRecord.refreshToken.length === 0
  ) {
    throw validationError("The v1 auth record is missing a refresh token.");
  }
  const keyring =
    options.keyring ?? (options.store instanceof FileTokenStore ? options.store.keyring : undefined);
  if (!keyring) throw validationError("Migration requires a keyring or a token store.");
  if (options.removeSource && !options.sourcePath) {
    throw validationError("--remove-source requires the v1 source file path.");
  }

  const now = options.now ?? Date.now;
  const timestamp = nowIso(now);
  const tokens: LinkTokens = {
    refreshToken: authFileRecord.refreshToken,
    redditUsername: authFileRecord.username ?? "",
    grantedScopes: (authFileRecord.scope ?? "")
      .split(" ")
      .filter((scope) => scope.length > 0),
  };
  const envelope = encrypt(JSON.stringify(tokens), principalId, keyring.active);
  const record: TokenRecordV2 = {
    ...envelope,
    createdAt: authFileRecord.createdAt ?? timestamp,
    updatedAt: timestamp,
    linkedAt: timestamp,
    redditUsername: tokens.redditUsername,
    grantedScopes: tokens.grantedScopes,
    needsRelink: false,
  };

  if (options.store) await options.store.link(principalId, tokens);

  let sourceRenamedTo: string | undefined;
  if (options.removeSource && options.sourcePath) {
    const source = expandHome(options.sourcePath);
    const destination = `${source}.migrated`;
    try {
      await fs.rename(source, destination);
      sourceRenamedTo = destination;
    } catch (error) {
      // A missing source is not a rename: never claim one happened.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return { principalId, record, sourceRenamedTo, sourceRemoved: false };
}

/** Read a v1 auth file through the existing 0600 helper (used by the CLI). */
export { readAuthFile };
