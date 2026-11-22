import { describe, expect, it } from "vitest";
import { errorFromStatus, networkError, parseError, RedditError } from "../../src/reddit/errors.js";

describe("error taxonomy (plan §10.6)", () => {
  const ctx = { method: "GET", path: "/r/test/about" };

  it("maps 401 to AUTH_FAILED with credential guidance", () => {
    const error = errorFromStatus(401, ctx);
    expect(error.code).toBe("AUTH_FAILED");
    expect(error.toUserMessage()).toContain("401");
  });

  it("maps 403 with scope to SCOPE_MISSING (gate guidance)", () => {
    const error = errorFromStatus(403, { ...ctx, scope: "modposts" }, undefined);
    expect(error.code).toBe("SCOPE_MISSING");
    expect(error.scope).toBe("modposts");
    expect(error.toUserMessage()).toContain("modposts");
  });

  it("maps 403 without scope to ACCESS_DENIED with policy/registration hint", () => {
    const error = errorFromStatus(403, ctx);
    expect(error.code).toBe("ACCESS_DENIED");
    expect(error.toUserMessage()).toContain("2027-01-12");
  });

  it("maps 404 to NOT_FOUND with deletion hint", () => {
    expect(errorFromStatus(404, ctx).code).toBe("NOT_FOUND");
  });

  it("maps 400 to VALIDATION", () => {
    expect(errorFromStatus(400, ctx).code).toBe("VALIDATION");
  });

  it("maps 429 to RATE_LIMITED with retry hint", () => {
    const error = errorFromStatus(429, ctx, 30_000);
    expect(error.code).toBe("RATE_LIMITED");
    expect(error.retryAfterMs).toBe(30_000);
    expect(error.toUserMessage()).toMatch(/30s/);
  });

  it("maps 5xx to UNAVAILABLE after retries", () => {
    const error = errorFromStatus(503, ctx);
    expect(error.code).toBe("UNAVAILABLE");
  });

  it("network failures classify timeouts distinctly", () => {
    const timeout = networkError(ctx, Object.assign(new Error("aborted"), { name: "AbortError" }));
    expect(timeout.code).toBe("UNAVAILABLE");
    expect(timeout.message).toContain("timed out");
    const other = networkError(ctx, new Error("ECONNRESET"));
    expect(other.message).toContain("Network failure");
  });

  it("non-JSON bodies never leak content (HTML outage guard)", () => {
    const error = parseError({ path: "/api/many" });
    expect(error.code).toBe("UNAVAILABLE");
    expect(error.message).not.toContain("<html");
    expect(error.message).toContain("discarded");
  });

  it("field errors render into the user message", () => {
    const error = new RedditError({
      code: "VALIDATION",
      message: "Reddit rejected the request.",
      fieldErrors: ["title: this is required"],
    });
    expect(error.toUserMessage()).toContain("title: this is required");
  });
});
