/**
 * Audit log (plan FR-17): append-only JSONL record of every mutating tool
 * call — who (user context), what (tool + arguments), when, outcome.
 * Supports the Responsible Builder Policy's transparency clause.
 */

import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { expandHome } from "../reddit/auth.js";
import { principalHash, type Principal } from "../auth/principal.js";

export interface AuditEntry {
  timestamp: string;
  tool: string;
  /** Reddit username (retained for compatibility). Never a credential. */
  user: string | undefined;
  arguments: Record<string, unknown>;
  outcome: "success" | "error";
  /** Short result summary (e.g. created thing id) — never secrets. */
  detail?: string;
  errorCode?: string;
  /** Hashed principal id (principalHash) — NEVER the raw id or subject/PII. */
  principal?: string;
  /** Token issuer (safe, non-PII) when the call was authenticated. */
  issuer?: string;
  /** OAuth client id from the verified request context, when available. */
  clientId?: string;
  /** Correlates the audit row with one inbound request, when available. */
  requestId?: string;
}

export interface RequestIdentity {
  clientId?: string;
  requestId?: string;
}

/**
 * Secret-free attribution for a mutating tool call. The raw principal id is
 * hashed; no subject, email or Reddit identity beyond the existing `user`
 * (Reddit username) field is ever emitted. Only defined fields are returned.
 */
export function auditAttribution(
  principal?: Principal,
  request?: RequestIdentity,
): Pick<AuditEntry, "principal" | "issuer" | "clientId" | "requestId"> {
  const out: Pick<AuditEntry, "principal" | "issuer" | "clientId" | "requestId"> = {};
  if (principal !== undefined) {
    out.principal = principalHash(principal.id);
    if (principal.issuer) out.issuer = principal.issuer;
  }
  if (request?.clientId !== undefined) out.clientId = request.clientId;
  if (request?.requestId !== undefined) out.requestId = request.requestId;
  return out;
}

export class AuditLogger {
  private readonly filePath: string;
  private readonly enabled: boolean;
  private readonly onFailure?: (error: Error, entry: AuditEntry) => void;

  constructor(
    filePath: string,
    enabled: boolean,
    onFailure?: (error: Error, entry: AuditEntry) => void,
  ) {
    this.filePath = expandHome(filePath);
    // The audit log is on whenever any mutating tool can exist.
    this.enabled = enabled;
    this.onFailure = onFailure;
  }

  /**
   * Append one JSONL entry. Always fail-open: a write problem never throws and
   * never disables the logger — the next mutation still attempts an append.
   * Returns true on success, false on failure so the caller can emit exactly
   * one structured ERROR log per failed append (without args or secrets).
   */
  async record(entry: AuditEntry): Promise<boolean> {
    if (!this.enabled) return true;
    const line = `${JSON.stringify(entry)}\n`;
    try {
      // F-07: create the parent dir 0700 (mode applies to newly created dirs).
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      // F-07: O_NOFOLLOW refuses to append through a symlink; opening with
      // 0600 creates a new file privately, and chmod on EVERY open repairs an
      // existing file that was left with looser permissions (mirrors auth.ts).
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
      const handle = await fs.open(this.filePath, flags, 0o600);
      try {
        await handle.chmod(0o600);
        await handle.write(line);
      } finally {
        await handle.close();
      }
      return true;
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      this.onFailure?.(error, entry);
      return false;
    }
  }
}
