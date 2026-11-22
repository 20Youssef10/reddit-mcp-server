/**
 * Stage 6 foundation: principal identity + secret-free audit digests.
 * Reddit identity is only ever derived from verified claims, never tool args.
 */

import { describe, expect, it } from "vitest";
import {
  PrincipalError,
  parsePrincipalId,
  principalFromClaims,
  principalHash,
  principalId,
  principalLogFields,
  validatePrincipal,
  type Principal,
} from "../../src/auth/principal.js";

const ISSUER = "https://issuer.example.com";
const SUBJECT = "user-123";

describe("principalId", () => {
  it("is stable for the same issuer/subject and uniquely names the pair", () => {
    const id = principalId(ISSUER, SUBJECT);
    expect(id).toBe(`${ISSUER}|${SUBJECT}`);
    expect(principalId(ISSUER, SUBJECT)).toBe(id);
    expect(principalId(ISSUER, "user-456")).not.toBe(id);
    expect(principalId("https://other.example.com", SUBJECT)).not.toBe(id);
  });

  it("rejects malformed values (empty, non-string, separator, oversized)", () => {
    expect(() => principalId("", SUBJECT)).toThrow(PrincipalError);
    expect(() => principalId(ISSUER, "  ")).toThrow(PrincipalError);
    expect(() => principalId(ISSUER, 42 as unknown as string)).toThrow(/must be a string/);
    expect(() => principalId(`${ISSUER}|evil`, SUBJECT)).toThrow(/separator/);
    expect(() => principalId(ISSUER, "a".repeat(513))).toThrow(/at most/);
  });

  it("round-trips through parsePrincipalId and rejects ambiguous ids", () => {
    expect(parsePrincipalId(principalId(ISSUER, SUBJECT))).toEqual({
      issuer: ISSUER,
      subject: SUBJECT,
    });
    expect(() => parsePrincipalId("no-separator")).toThrow(/Malformed/);
    expect(() => parsePrincipalId("a|b|c")).toThrow(/Malformed/);
  });
});

describe("principalHash", () => {
  it("is deterministic, salted, and secret-free", () => {
    const id = principalId(ISSUER, SUBJECT);
    const hash = principalHash(id);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(principalHash(id)).toBe(hash);
    expect(hash).not.toContain(ISSUER);
    expect(hash).not.toContain(SUBJECT);
    expect(hash).not.toContain(id);
    expect(principalHash(principalId(ISSUER, "user-456"))).not.toBe(hash);
  });

  it("never emits raw identity fields in log helpers", () => {
    const principal: Principal = {
      ...principalFromClaims({
        issuer: ISSUER,
        subject: SUBJECT,
        redditUsername: "alice",
      }),
    };
    const fields = principalLogFields(principal);
    expect(Object.keys(fields).sort()).toEqual(["idHash", "issuer"]);
    expect(JSON.stringify(fields)).not.toContain("alice");
    expect(JSON.stringify(fields)).not.toContain(SUBJECT);
    expect(fields.idHash).toBe(principalHash(principal.id));
  });
});

describe("validatePrincipal / principalFromClaims", () => {
  const valid: Principal = {
    id: principalId(ISSUER, SUBJECT),
    issuer: ISSUER,
    subject: SUBJECT,
    redditUsername: "alice",
    redditScopes: ["identity", "read"],
    displayName: "Alice",
  };

  it("accepts a well-formed principal", () => {
    expect(validatePrincipal(valid)).toEqual(valid);
  });

  it("rejects a mismatched id and a tool-argument-shaped object", () => {
    expect(() => validatePrincipal({ ...valid, id: "attacker|chosen" })).toThrow(/id must equal/);
    // A tool argument carrying a Reddit username but no verified issuer/subject
    // is never sufficient to establish identity.
    expect(() => validatePrincipal({ redditUsername: "alice", displayName: "Alice" })).toThrow(
      /issuer must be a string/,
    );
    expect(() => validatePrincipal(null)).toThrow(PrincipalError);
    expect(() => validatePrincipal([])).toThrow(PrincipalError);
  });

  it("validates server-derived Reddit metadata", () => {
    expect(() => validatePrincipal({ ...valid, redditUsername: "not a name!" })).toThrow(
      /valid Reddit username/,
    );
    expect(() => validatePrincipal({ ...valid, redditScopes: [] })).toThrow(/non-empty array/);
    expect(() => validatePrincipal({ ...valid, redditScopes: "identity" })).toThrow(/non-empty array/);
  });

  it("builds only from verified claims and ignores unknown claim keys", () => {
    const result = principalFromClaims({
      issuer: ISSUER,
      subject: SUBJECT,
      redditUsername: "alice",
      redditScopes: ["read"],
      isAdmin: true, // must not leak into the Principal
    } as Parameters<typeof principalFromClaims>[0]);
    expect(result).toEqual({
      id: principalId(ISSUER, SUBJECT),
      issuer: ISSUER,
      subject: SUBJECT,
      redditUsername: "alice",
      redditScopes: ["read"],
    });
    expect("isAdmin" in result).toBe(false);
  });
});
