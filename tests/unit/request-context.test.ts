/**
 * Stage 6 foundation: the combined AsyncLocalStorage context.
 * The scope wrappers must remain byte-compatible with the F-04 behavior.
 */

import { describe, expect, it } from "vitest";
import { principalFromClaims } from "../../src/auth/principal.js";
import {
  getContext,
  getPrincipal,
  getScope,
  runWithContext,
  runWithScope,
} from "../../src/util/request-context.js";

const principal = principalFromClaims({ issuer: "https://issuer.example.com", subject: "u-1" });

describe("runWithContext / getContext", () => {
  it("carries both scope and principal, and is absent outside a request", () => {
    expect(getContext()).toBeUndefined();
    expect(getPrincipal()).toBeUndefined();
    const seen = runWithContext({ scope: { requiredScopes: ["read"], gate: "read" }, principal }, () => {
      expect(getScope()).toEqual({ requiredScopes: ["read"], gate: "read" });
      expect(getPrincipal()).toEqual(principal);
      return getContext();
    });
    expect(seen?.principal).toEqual(principal);
    expect(getContext()).toBeUndefined();
  });

  it("nests correctly: scope wrapper keeps principal, context wrapper overrides", () => {
    runWithContext({ scope: { requiredScopes: ["read"] }, principal }, () => {
      runWithScope({ requiredScopes: ["submit"], gate: "write" }, () => {
        expect(getScope()).toEqual({ requiredScopes: ["submit"], gate: "write" });
        expect(getPrincipal()).toEqual(principal);
      });
    });

    runWithScope({ requiredScopes: ["read"] }, () => {
      runWithContext({ scope: { requiredScopes: ["modlog"], gate: "mod" } }, () => {
        expect(getScope()).toEqual({ requiredScopes: ["modlog"], gate: "mod" });
        expect(getPrincipal()).toBeUndefined(); // stdio calls carry no principal
      });
    });
  });

  it("isolates concurrent requests with different principals, even across awaits", async () => {
    const other = principalFromClaims({
      issuer: "https://issuer.example.com",
      subject: "u-2",
      redditUsername: "bob",
    });
    const alice = runWithContext({ scope: { requiredScopes: ["read"] }, principal }, async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
      return getPrincipal()?.subject;
    });
    const bob = runWithContext({ scope: { requiredScopes: ["submit"] }, principal: other }, async () =>
      getPrincipal()?.subject,
    );
    await Promise.all([alice, bob]).then(([a, b]) => {
      expect(a).toBe("u-1");
      expect(b).toBe("u-2");
    });
    expect(getPrincipal()).toBeUndefined();
  });
});

describe("backward-compatible scope wrappers", () => {
  it("getScope()/runWithScope() behave exactly as before", () => {
    const scope = { requiredScopes: ["submit"], gate: "write" };
    expect(runWithScope(scope, () => getScope())).toEqual(scope);
    expect(getScope()).toBeUndefined();
  });

  it("a scope-only call exposes no principal (stdio has none)", () => {
    runWithScope({ requiredScopes: ["read"] }, () => {
      expect(getPrincipal()).toBeUndefined();
      expect(getContext()?.principal).toBeUndefined();
    });
  });
});
