/**
 * Live private-message tools.
 *
 * Gated by REDDIT_ENABLE_MESSAGES (the same gate that registers the tools)
 * plus REDDIT_LIVE_MESSAGE_RECIPIENT — a real, consenting redditor. Reddit
 * requires recipient consent for private communications; never point this at
 * an arbitrary account.
 *
 * Residue note: the tool surface has no "delete message" operation, so a sent
 * message cannot be cleaned up. Use a throwaway/consenting recipient only.
 */

import { expect, it } from "vitest";
import {
  callTool,
  describeLiveMessages,
  messageRecipient,
  uniqueTitle,
  withApiPacing,
  withClient,
  withSpacing,
} from "./harness.js";

describeLiveMessages("live messages (requires REDDIT_ENABLE_MESSAGES + recipient)", () => {
  it(
    "reddit_send_message sends a confirmed DM to the opted-in recipient",
    async () => {
      await withClient(async (client) => {
        const result = await withSpacing(() =>
          callTool<{ sent: boolean; to: string }>(client, "reddit_send_message", {
            to: messageRecipient,
            subject: uniqueTitle("MCP live message").slice(0, 100),
            text: "Automated live conformance test. No action required.",
            confirm: true,
          }),
        );
        expect(result.sent).toBe(true);
        expect(result.to).toBe(messageRecipient);
      });
    },
    60_000,
  );

  it(
    "reddit_mark_inbox_read marks the inbox as read",
    async () => {
      await withClient(async (client) => {
        const result = await withApiPacing(() =>
          callTool<{ marked: boolean }>(client, "reddit_mark_inbox_read", {}),
        );
        expect(result.marked).toBe(true);

        const unread = await withApiPacing(() =>
          callTool<{ box: string; messages: unknown[] }>(client, "reddit_get_inbox", {
            box: "unread",
            limit: 5,
          }),
        );
        expect(unread.box).toBe("unread");
        expect(Array.isArray(unread.messages)).toBe(true);
      });
    },
    45_000,
  );
});
