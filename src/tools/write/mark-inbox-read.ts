import { z } from "zod";
import { defineTool } from "../define.js";

/** FR-03: mark all inbox items read (Appendix A.2, ID annotation). */
export const markInboxReadTool = defineTool({
  name: "reddit_mark_inbox_read",
  title: "Mark inbox read",
  description:
    "Marks every item in the authorised user's inbox as read. " +
    "Use it after the human has reviewed their messages. Audit-logged.",
  domain: "write",
  gate: "write",
  requiresUserAuth: true,
  requiredScopes: ["privatemessages"],
  profile: "full",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({}),
  outputSchema: z.object({
    marked: z.boolean(),
  }),
  mutating: true,
  handler: async (_input, ctx) => {
    await ctx.reddit.markInboxRead();
    return { data: { marked: true }, text: "All inbox items marked as read." };
  },
});
