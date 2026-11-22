/**
 * Opaque continuation tokens (plan FR-08): Reddit anchors and /api/morechildren
 * IDs wrapped as base64url-encoded JSON so clients treat them as opaque.
 *
 * The payload is a discriminated union so an `after` cursor can never be
 * mistaken for a more-children continuation token (or vice versa). Legacy
 * `{v:1,a}` cursors minted before the discriminator existed are still decodable.
 */

import { RedditError } from "../reddit/errors.js";

interface AfterCursorPayload {
  v: 1;
  t: "after";
  /** Reddit "after" anchor (fullname of the last item in the page). */
  a: string;
}

interface LegacyAfterCursorPayload {
  v: 1;
  t?: undefined;
  a: string;
}

interface MoreChildrenPayload {
  v: 1;
  t: "morechildren";
  /** Base36 IDs accepted by /api/morechildren. */
  ids: string[];
}

type CursorPayload = AfterCursorPayload | LegacyAfterCursorPayload | MoreChildrenPayload;

/** Hard bound on IDs carried by one continuation token (defence against abuse). */
const MAX_TOKEN_IDS = 200;
const MAX_ID_LENGTH = 64;

function encode(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function parse(token: string | null | undefined): CursorPayload {
  if (token === null || token === undefined || token === "") {
    throw new RedditError({
      code: "VALIDATION",
      message: "Invalid continuation token: none provided. Re-run the listing without a cursor.",
    });
  }
  let payload: CursorPayload;
  try {
    payload = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as CursorPayload;
  } catch {
    // Typed so the registry yields `VALIDATION:` + curated guidance in the
    // human text and a taxonomy code in `_meta` (H6). No stack to the client.
    throw new RedditError({
      code: "VALIDATION",
      message: "Invalid pagination cursor: not a cursor produced by this server. Re-run the listing without a cursor.",
    });
  }
  if (payload?.v !== 1 || typeof payload !== "object") {
    throw new RedditError({
      code: "VALIDATION",
      message: "Invalid pagination cursor: unrecognised format. Re-run the listing without a cursor.",
    });
  }
  return payload;
}

export function encodeCursor(after: string | null | undefined): string | undefined {
  if (after === null || after === undefined || after === "") return undefined;
  return encode({ v: 1, t: "after", a: after });
}

export function decodeCursor(cursor: string | null | undefined): string | undefined {
  if (cursor === null || cursor === undefined || cursor === "") return undefined;
  const payload = parse(cursor);
  if (payload.t === "morechildren") {
    throw new RedditError({
      code: "VALIDATION",
      message:
        "Invalid pagination cursor: this is a more-children continuation token, not an after cursor. " +
        "Re-run the listing without a cursor.",
    });
  }
  if (typeof payload.a !== "string" || payload.a.length === 0) {
    throw new RedditError({
      code: "VALIDATION",
      message: "Invalid pagination cursor: unrecognised format. Re-run the listing without a cursor.",
    });
  }
  return payload.a;
}

/** Encode the remaining /api/morechildren IDs as an opaque continuation token. */
export function encodeMoreChildrenToken(ids: readonly string[] | undefined): string | undefined {
  if (ids === undefined || ids.length === 0) return undefined;
  return encode({ v: 1, t: "morechildren", ids: ids.slice(0, MAX_TOKEN_IDS).map(String) });
}

/** Decode a more-children token; rejects an `after` cursor with a typed error. */
export function decodeMoreChildrenToken(token: string | null | undefined): string[] | undefined {
  if (token === null || token === undefined || token === "") return undefined;
  const payload = parse(token);
  if (
    payload.t !== "morechildren" ||
    !Array.isArray(payload.ids) ||
    payload.ids.length === 0 ||
    payload.ids.length > MAX_TOKEN_IDS ||
    payload.ids.some((id) => typeof id !== "string" || id.length === 0 || id.length > MAX_ID_LENGTH)
  ) {
    throw new RedditError({
      code: "VALIDATION",
      message:
        "Invalid more-children continuation token: expected opaque output from a previous get-comments call. " +
        "Re-run the listing without it.",
    });
  }
  return payload.ids;
}
