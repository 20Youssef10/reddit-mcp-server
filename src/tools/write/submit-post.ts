import { z } from "zod";
import { annotationsFor, defineTool, HUMAN_CONFIRMATION_NOTE } from "../define.js";
import { BodyTextSchema, SubredditNameSchema, TitleSchema } from "../../util/validation.js";

/** FR-03: submit a text or link post (Appendix A.2; safeguard cap: 5/hour). */
export const submitPostTool = defineTool({
  name: "reddit_submit_post",
  title: "Submit a post",
  description:
    "Submits a text (self) or link post to a subreddit on behalf of the authorised user. " +
    "Safeguards: max 5 posts/hour, minimum 15s between content-creating actions, audit-logged. " +
    "Confirm the target subreddit and title with the human before calling. " +
    HUMAN_CONFIRMATION_NOTE,
  domain: "write",
  gate: "write",
  requiresUserAuth: true,
  requiredScopes: ["submit"],
  profile: "standard",
  annotations: annotationsFor("create"),
  inputSchema: z
    .object({
      subreddit: SubredditNameSchema.describe("Target subreddit"),
      title: TitleSchema.describe("Post title"),
      kind: z.enum(["self", "link"]).describe("self = text post, link = URL post"),
      text: BodyTextSchema.optional().describe("Body text (required for kind=self)"),
      url: z.string().url().max(2_048).optional().describe("Link URL (required for kind=link)"),
      flair_id: z.string().max(64).optional().describe("Flair template id from reddit_get_flair_options"),
      nsfw: z.boolean().optional().describe("Mark the post 18+"),
      spoiler: z.boolean().optional().describe("Mark the post as a spoiler"),
      send_replies: z.boolean().optional().describe("Send inbox replies for the post (default true)"),
      resubmit: z
        .boolean()
        .optional()
        .describe("Explicitly bypass Reddit's duplicate-post protection (default false — protection active)"),
    })
    .refine((v) => (v.kind === "self" ? v.text !== undefined : v.url !== undefined), "kind=self requires text; kind=link requires url"),
  outputSchema: z.object({
    thingId: z.string().describe("Created post fullname (t3_...)"),
    url: z.string().optional(),
  }),
  mutating: true,
  safeguard: "post",
  handler: async (input, ctx) => {
    const ref = await ctx.reddit.submitPost({
      subreddit: input.subreddit,
      title: input.title,
      kind: input.kind,
      text: input.text,
      url: input.url,
      flairId: input.flair_id,
      nsfw: input.nsfw,
      spoiler: input.spoiler,
      sendReplies: input.send_replies,
      resubmit: input.resubmit,
    });
    return {
      data: { thingId: ref.thingId, url: ref.url },
      text: `Posted to r/${input.subreddit}: ${ref.url ?? ref.thingId}`,
    };
  },
});
