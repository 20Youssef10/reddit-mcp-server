/**
 * Opaque pagination cursors (plan FR-08): Reddit `after` anchors wrapped as
 * base64url-encoded JSON so clients treat them as opaque tokens.
 */

interface CursorPayload {
  v: 1;
  /** Reddit "after" anchor (fullname of the last item in the page). */
  a: string;
}

export function encodeCursor(after: string | null | undefined): string | undefined {
  if (after === null || after === undefined || after === "") return undefined;
  const payload: CursorPayload = { v: 1, a: after };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string | null | undefined): string | undefined {
  if (cursor === null || cursor === undefined || cursor === "") return undefined;
  let payload: CursorPayload;
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    payload = JSON.parse(json) as CursorPayload;
  } catch {
    throw new Error("Invalid pagination cursor: not a cursor produced by this server. Re-run the listing without a cursor.");
  }
  if (payload?.v !== 1 || typeof payload.a !== "string") {
    throw new Error("Invalid pagination cursor: unrecognised format. Re-run the listing without a cursor.");
  }
  return payload.a;
}
