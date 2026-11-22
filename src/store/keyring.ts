/**
 * Stage 6 — encrypted token envelope keyring.
 *
 * Security invariants (all enforced here, not left to callers):
 *  - AES-256-GCM with a FRESH 96-bit nonce for every write. If the CSPRNG is
 *    unavailable or misbehaves, encryption fails closed (no record is written).
 *  - GCM AAD binds the principal id AND the record version. A ciphertext can
 *    therefore not be moved to another user, nor downgraded to another schema
 *    version, without detection.
 *  - Key material is never logged, echoed in an error, or placed in a record.
 *    Records carry only a public `kid` so rotation can double-read old data.
 *  - Every integrity/identity failure is reported as one generic
 *    AUTH_REQUIRED error: no stack, ciphertext, nonce or key material leaks.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RedditError } from "../reddit/errors.js";

/** Record schema version and algorithm — also the AAD binding inputs. */
export const TOKEN_RECORD_VERSION = 2 as const;
export const TOKEN_ALG = "AES-256-GCM" as const;
const NONCE_BYTES = 12;
const KEY_BYTES = 32;

/** Minimal structural view of the Stage 6 config (no import cycle). */
export interface KeyConfig {
  tokenKey?: string;
  tokenKeyFile?: string;
  tokenKeyId?: string;
}

/** A 256-bit key plus its public identifier. Never log `key`. */
export interface MasterKey {
  readonly kid: string;
  readonly key: Buffer;
}

/** Encrypted fields of a v2 token record (base64 strings). */
export interface EncryptedEnvelope {
  version: 2;
  kid: string;
  alg: "AES-256-GCM";
  nonce: string;
  aad: string;
  ciphertext: string;
}

export interface EncryptOptions {
  /** Defaults to TOKEN_RECORD_VERSION. Included in AAD. */
  version?: number;
  /** CSPRNG seam (tests inject a failure to prove fail-closed behaviour). */
  rng?: (size: number) => Buffer;
}

function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

/**
 * The ONE error surface for corrupted, tampered, foreign or undecryptable
 * records. Deliberately generic and secret-free: callers may render
 * `toUserMessage()` straight to a client without exposing a stack trace.
 */
export function makeAuthRequiredError(): RedditError {
  return new RedditError({
    code: "AUTH_REQUIRED",
    message: "Stored authorisation is invalid or could not be verified. Re-link your Reddit account.",
    hint: "Complete the authenticated link flow again for this principal.",
  });
}

function configError(message: string): RedditError {
  return new RedditError({ code: "CONFIG_MISSING", message });
}

/** AAD = domain separator + version + principal id. Both inputs are bound. */
export function deriveAad(principalId: string, version: number): Buffer {
  return Buffer.from(`reddit-mcp-token-store\u0000v${version}\u0000${principalId}`, "utf8");
}

function decodeBase64Strict(value: string): Buffer {
  if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw makeAuthRequiredError();
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) throw makeAuthRequiredError();
  return decoded;
}

/**
 * Load the master key. Fail closed when nothing is configured, when the key
 * file is not a 0600 regular file, or when the decoded key is not 256 bits.
 * `MCP_TOKEN_KEY` is base64; a literal 32-byte ASCII key is also accepted for
 * operator ergonomics. The optional `tokenKeyId` defaults to a fingerprint of
 * the key so an unconfigured kid is still stable across restarts.
 */
export async function loadMasterKey(config: KeyConfig): Promise<MasterKey> {
  const fromEnv = config.tokenKey?.trim();
  const fromFile = config.tokenKeyFile?.trim();
  if (!fromEnv && !fromFile) {
    throw configError("A token key is required: set MCP_TOKEN_KEY or MCP_TOKEN_KEY_FILE.");
  }

  let raw: Buffer;
  if (fromEnv) {
    const asBase64 = Buffer.from(fromEnv, "base64");
    if (asBase64.length === KEY_BYTES && asBase64.toString("base64") === fromEnv) {
      raw = asBase64;
    } else {
      // Literal 32-character ASCII keys are accepted; anything else is fatal.
      const asLiteral = Buffer.from(fromEnv, "utf8");
      if (asLiteral.length !== KEY_BYTES) {
        throw configError("MCP_TOKEN_KEY must be base64 for a 256-bit key (32 bytes).");
      }
      raw = asLiteral;
    }
  } else {
    const filePath = expandHome(fromFile!);
    // lstat: never follow a symlink, otherwise an attacker who can replace the
    // path could point us at their own 0600 key file.
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(filePath);
    } catch {
      throw configError("MCP_TOKEN_KEY_FILE could not be read.");
    }
    if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o777) !== 0o600) {
      throw configError("MCP_TOKEN_KEY_FILE must be a regular file with permissions 0600.");
    }
    let encoded: string;
    try {
      encoded = (await fs.readFile(filePath, "utf8")).trim();
    } catch {
      throw configError("MCP_TOKEN_KEY_FILE could not be read.");
    }
    // Key files hold the same base64 value as MCP_TOKEN_KEY; a literal
    // 32-byte ASCII key is accepted for operator compatibility.
    const asBase64 = Buffer.from(encoded, "base64");
    if (asBase64.length === KEY_BYTES && asBase64.toString("base64") === encoded) {
      raw = asBase64;
    } else {
      raw = Buffer.from(encoded, "utf8");
    }
  }

  if (raw.length !== KEY_BYTES) {
    throw configError("The token key must be exactly 32 bytes (AES-256).");
  }
  const kid =
    config.tokenKeyId?.trim() ||
    `sha256:${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
  return { kid, key: raw };
}

/** AES-256-GCM envelope encryption. `aad` is the explicit principal id. */
export function encrypt(
  plaintext: string,
  aad: string,
  key: MasterKey,
  options: EncryptOptions = {},
): EncryptedEnvelope {
  if (typeof aad !== "string" || aad.length === 0) throw makeAuthRequiredError();
  if (typeof plaintext !== "string") throw makeAuthRequiredError();
  const version = options.version ?? TOKEN_RECORD_VERSION;
  // The envelope declares version 2; never emit an envelope whose declared
  // version disagrees with the version authenticated in AAD.
  if (version !== TOKEN_RECORD_VERSION) {
    throw new RedditError({ code: "VALIDATION", message: "Only token record version 2 is supported." });
  }

  let nonce: Buffer;
  try {
    nonce = (options.rng ?? randomBytes)(NONCE_BYTES);
  } catch {
    // RNG failure: fail closed, never fall back to a predictable nonce.
    throw makeAuthRequiredError();
  }
  if (!Buffer.isBuffer(nonce) || nonce.length !== NONCE_BYTES) throw makeAuthRequiredError();

  const cipher = createCipheriv("aes-256-gcm", key.key, nonce);
  cipher.setAAD(deriveAad(aad, version));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: TOKEN_RECORD_VERSION,
    kid: key.kid,
    alg: TOKEN_ALG,
    nonce: nonce.toString("base64"),
    aad,
    // Auth tag is appended to the ciphertext; both are encrypted material.
    ciphertext: Buffer.concat([body, tag]).toString("base64"),
  };
}

/**
 * Decrypt an envelope. `key` may be the active MasterKey, an array of keys,
 * or a Keyring (which resolves by `kid` and enables dual-read migration).
 * Any malformed/tampered/foreign record yields the SAME generic error.
 */
export function decrypt(
  record: EncryptedEnvelope,
  aad: string,
  key: MasterKey | readonly MasterKey[] | Keyring,
): string {
  const envelope = record as Partial<EncryptedEnvelope> | null;
  if (
    !envelope ||
    envelope.version !== TOKEN_RECORD_VERSION ||
    envelope.alg !== TOKEN_ALG ||
    typeof envelope.kid !== "string" ||
    typeof envelope.nonce !== "string" ||
    typeof envelope.aad !== "string" ||
    typeof envelope.ciphertext !== "string"
  ) {
    throw makeAuthRequiredError();
  }
  // The caller supplies the principal it believes this record belongs to.
  // Refuse a foreign `aad` before doing any cryptographic work.
  if (envelope.aad !== aad || aad.length === 0) throw makeAuthRequiredError();

  const keys: readonly MasterKey[] =
    key instanceof Keyring ? key.keys() : "kid" in key ? [key] : key;
  const candidate = keys.find((entry) => entry.kid === envelope.kid);
  if (!candidate) throw makeAuthRequiredError();

  let nonce: Buffer;
  let sealed: Buffer;
  try {
    nonce = decodeBase64Strict(envelope.nonce);
    sealed = decodeBase64Strict(envelope.ciphertext);
  } catch {
    throw makeAuthRequiredError();
  }
  if (nonce.length !== NONCE_BYTES || sealed.length <= 16) throw makeAuthRequiredError();

  try {
    const decipher = createDecipheriv("aes-256-gcm", candidate.key, nonce);
    decipher.setAAD(deriveAad(envelope.aad, envelope.version));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.length - 16)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw makeAuthRequiredError();
  }
}

/**
 * Active key + retired keys. `find()` is the dual-read path used during
 * rotation: a record written under an old `kid` still decrypts until it is
 * lazily re-encrypted on read.
 */
export class Keyring {
  readonly active: MasterKey;
  private readonly retired: readonly MasterKey[];

  constructor(active: MasterKey, retired: readonly MasterKey[] = []) {
    if (!active || active.key.length !== KEY_BYTES) throw configError("Invalid master key.");
    this.active = active;
    this.retired = retired.filter((entry) => entry.kid !== active.kid);
  }

  find(kid: string): MasterKey | undefined {
    if (kid === this.active.kid) return this.active;
    return this.retired.find((entry) => entry.kid === kid);
  }

  keys(): readonly MasterKey[] {
    return [this.active, ...this.retired];
  }

  has(kid: string): boolean {
    return this.find(kid) !== undefined;
  }

  /** Return a NEW keyring; the old one stays usable until callers swap it. */
  rotate(next: MasterKey): Keyring {
    return new Keyring(next, this.keys());
  }
}

/** Functional rotation helper: current key/keyring + new key => rotated ring. */
export function rotateKey(current: Keyring | MasterKey, next: MasterKey): Keyring {
  const base = current instanceof Keyring ? current : new Keyring(current);
  return base.rotate(next);
}
