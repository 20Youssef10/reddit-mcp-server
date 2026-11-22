/**
 * Stage 6 foundation: the authenticated principal model.
 *
 * A Principal is derived ONLY from verified token claims by the trusted
 * transport layer (future Streamable HTTP / OAuth middleware). There is
 * deliberately no constructor that accepts a tool-call argument object:
 * Reddit identity must never be taken from tool arguments. `validatePrincipal`
 * and `principalFromClaims` are the only public builders and both require a
 * verified issuer + subject pair.
 *
 * The stable id is `<issuer>|<subject>`; `principalHash` produces a salted,
 * secret-free digest suitable for logs and audit records (the raw subject may
 * be an email or other PII and must never be logged).
 */

import { createHmac, randomBytes } from "node:crypto";

export interface Principal {
  id: string;
  issuer: string;
  subject: string;
  redditUsername?: string;
  redditScopes?: string[];
  displayName?: string;
}

export class PrincipalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrincipalError";
  }
}

const ID_SEPARATOR = "|";
const MAX_PART_LENGTH = 512;
const MAX_ID_LENGTH = MAX_PART_LENGTH * 2 + 1;
const MAX_DISPLAY_NAME = 200;
const REDDIT_USERNAME_RE = /^[A-Za-z0-9_-]{1,20}$/;

/**
 * Server-side salt for audit digests. An operator may set MCP_PRINCIPAL_SALT
 * (an internal, undocumented knob — never part of describeConfig) so digests
 * stay stable across restarts; otherwise a fresh process salt is generated
 * once at module load. The salt itself is never emitted.
 */
const hashSalt: Buffer = (() => {
  const configured = process.env.MCP_PRINCIPAL_SALT;
  return configured && configured.length > 0
    ? Buffer.from(configured, "utf8")
    : randomBytes(32);
})();

function requireString(value: unknown, name: string, max = MAX_PART_LENGTH): string {
  if (typeof value !== "string") {
    throw new PrincipalError(`${name} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new PrincipalError(`${name} must not be empty.`);
  }
  if (trimmed.length > max) {
    throw new PrincipalError(`${name} must be at most ${max} characters.`);
  }
  return trimmed;
}

/** Stable, unambiguous id built from verified issuer + subject. */
export function principalId(issuer: string, subject: string): string {
  const iss = requireString(issuer, "issuer");
  const sub = requireString(subject, "subject");
  if (iss.includes(ID_SEPARATOR) || sub.includes(ID_SEPARATOR)) {
    throw new PrincipalError(
      `issuer and subject must not contain the id separator ${JSON.stringify(ID_SEPARATOR)}.`,
    );
  }
  return `${iss}${ID_SEPARATOR}${sub}`;
}

/** Split a well-formed id back into its parts (used by audited comparisons). */
export function parsePrincipalId(id: string): { issuer: string; subject: string } {
  const raw = requireString(id, "principal id", MAX_ID_LENGTH);
  const at = raw.indexOf(ID_SEPARATOR);
  if (at <= 0 || at === raw.length - 1 || raw.indexOf(ID_SEPARATOR, at + 1) !== -1) {
    throw new PrincipalError("Malformed principal id: expected '<issuer>|<subject>'.");
  }
  return { issuer: raw.slice(0, at), subject: raw.slice(at + 1) };
}

/** Salted, secret-free digest for logs/audit. Deterministic within a process. */
export function principalHash(id: string): string {
  const normalized = requireString(id, "principal id", MAX_ID_LENGTH);
  return createHmac("sha256", hashSalt).update(normalized, "utf8").digest("hex");
}

/** Fields safe to include in structured logs: no raw subject, no Reddit name. */
export function principalLogFields(principal: Principal): { idHash: string; issuer: string } {
  const valid = validatePrincipal(principal);
  return { idHash: principalHash(valid.id), issuer: valid.issuer };
}

/** Validate and normalise a principal from a trusted in-process value. */
export function validatePrincipal(value: unknown): Principal {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PrincipalError("principal must be an object.");
  }
  const candidate = value as Record<string, unknown>;
  const issuer = requireString(candidate.issuer, "issuer");
  const subject = requireString(candidate.subject, "subject");
  const id = requireString(candidate.id, "id", MAX_ID_LENGTH);
  if (id !== principalId(issuer, subject)) {
    throw new PrincipalError("principal.id must equal '<issuer>|<subject>' for its issuer/subject.");
  }

  const principal: Principal = { id, issuer, subject };

  if (candidate.redditUsername !== undefined) {
    const username = requireString(candidate.redditUsername, "redditUsername", 20);
    if (!REDDIT_USERNAME_RE.test(username)) {
      throw new PrincipalError("redditUsername must be a valid Reddit username.");
    }
    principal.redditUsername = username;
  }
  if (candidate.redditScopes !== undefined) {
    if (!Array.isArray(candidate.redditScopes) || candidate.redditScopes.length === 0) {
      throw new PrincipalError("redditScopes must be a non-empty array of scope strings.");
    }
    principal.redditScopes = candidate.redditScopes.map((scope) =>
      requireString(scope, "redditScopes[]", 100),
    );
  }
  if (candidate.displayName !== undefined) {
    principal.displayName = requireString(candidate.displayName, "displayName", MAX_DISPLAY_NAME);
  }
  return principal;
}

/** Verified token claims as supplied by the trusted HTTP auth middleware. */
export interface VerifiedClaims {
  issuer: unknown;
  subject: unknown;
  redditUsername?: unknown;
  redditScopes?: unknown;
  displayName?: unknown;
}

/**
 * Build a Principal from verified claims. This is the only entry point that
 * populates Reddit identity, and it is the responsibility of the caller to
 * pass claims from a validated token — never tool-call input.
 */
export function principalFromClaims(claims: VerifiedClaims): Principal {
  if (typeof claims !== "object" || claims === null || Array.isArray(claims)) {
    throw new PrincipalError("verified claims must be an object.");
  }
  const issuer = requireString(claims.issuer, "issuer");
  const subject = requireString(claims.subject, "subject");
  const candidate: Record<string, unknown> = {
    issuer,
    subject,
    id: principalId(issuer, subject),
  };
  for (const key of ["redditUsername", "redditScopes", "displayName"] as const) {
    if (claims[key] !== undefined) candidate[key] = claims[key];
  }
  return validatePrincipal(candidate);
}
