import { z } from "zod";
import { defineTool } from "../define.js";
import { ThingIdSchema } from "../../util/validation.js";

/** FR-03: report content to subreddit mods (Appendix A.2). */
export const reportContentTool = defineTool({
  name: "reddit_report_content",
  title: "Report content",
  description:
    "Reports a post or comment to the subreddit's moderators. " +
    "Choose a reason that matches the subreddit's rules (see reddit_get_subreddit_rules); " +
    "optional custom text adds context. Audit-logged.",
  domain: "write",
  gate: "write",
  requiresUserAuth: true,
  requiredScopes: ["report"],
  profile: "full",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: z.object({
    thing_id: ThingIdSchema.describe("Fullname of the post/comment to report"),
    reason: z.string().min(1).max(100).describe("Report reason (match a subreddit rule where possible)"),
    custom_text: z.string().max(500).optional().describe("Optional context for the moderators"),
  }),
  outputSchema: z.object({
    reported: z.boolean(),
    thingId: z.string(),
  }),
  mutating: true,
  handler: async (input, ctx) => {
    await ctx.reddit.reportContent({
      thingId: input.thing_id,
      reason: input.reason,
      customText: input.custom_text,
    });
    return {
      data: { reported: true, thingId: input.thing_id },
      text: `Reported ${input.thing_id} (${input.reason}).`,
    };
  },
});
