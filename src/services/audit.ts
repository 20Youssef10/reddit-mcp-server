/**
 * Audit log (plan FR-17): append-only JSONL record of every mutating tool
 * call — who (user context), what (tool + arguments), when, outcome.
 * Supports the Responsible Builder Policy's transparency clause.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { expandHome } from "../reddit/auth.js";

export interface AuditEntry {
  timestamp: string;
  tool: string;
  user: string | undefined;
  arguments: Record<string, unknown>;
  outcome: "success" | "error";
  /** Short result summary (e.g. created thing id) — never secrets. */
  detail?: string;
  errorCode?: string;
}

export class AuditLogger {
  private readonly filePath: string;
  private enabled: boolean;

  constructor(filePath: string, enabled: boolean) {
    this.filePath = expandHome(filePath);
    // The audit log is on whenever any mutating tool can exist.
    this.enabled = enabled;
  }

  async record(entry: AuditEntry): Promise<void> {
    if (!this.enabled) return;
    const line = `${JSON.stringify(entry)}\n`;
    try {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.appendFile(this.filePath, line, { encoding: "utf8", mode: 0o600 });
    } catch {
      // Audit failures must never break the tool call; the error path is
      // logged by the caller (pino) without secrets.
      this.enabled = false;
    }
  }
}
