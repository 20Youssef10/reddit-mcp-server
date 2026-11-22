/**
 * Live-suite precondition guard.
 *
 * Replaces the old `expect(true).toBe(true)` tautology. A skipped suite is a
 * skip; a requested-but-unconfigured suite is a hard failure. There is no
 * code path here that reports a green pass without the credentials the live
 * suites actually need.
 */

import { describe, expect, it } from "vitest";
import { liveRequested, missingLiveCredentials } from "./harness.js";

describe("live suite guard (no fake pass)", () => {
  if (!liveRequested) {
    it.skip("live suite is disabled — set REDDIT_LIVE_TESTS=1 with credentials to enable it", () => {
      // Intentionally empty: a skip is the honest result when not requested.
    });
    return;
  }

  const missing = missingLiveCredentials();

  if (missing.length > 0) {
    it("fails loudly when live tests are enabled without credentials", () => {
      throw new Error(
        `REDDIT_LIVE_TESTS=1 but required credentials are missing: ${missing.join(", ")}. ` +
          "The live suite refuses to report a fake pass — supply the credentials or unset REDDIT_LIVE_TESTS.",
      );
    });
  } else {
    it("confirms the credentials required for a live run are present", () => {
      // Meaningful assertions on the actual preconditions, not a tautology.
      expect(missing).toEqual([]);
      expect(process.env.REDDIT_CLIENT_ID?.trim()).toBeTruthy();
      expect(process.env.REDDIT_CLIENT_SECRET?.trim()).toBeTruthy();
      expect(missingLiveCredentials()).toEqual([]);
    });
  }
});
