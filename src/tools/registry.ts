/**
 * Tool registry (plan §10.7): registration, gate/profile/scope filtering and
 * deterministic `tools/list` ordering.
 *
 * Availability rules (all must hold):
 *   1. Profile: the tool's tier <= configured profile (minimal < standard < full).
 *   2. Gate: the tool's domain gate (if any) is enabled.
 *   3. Auth: user-auth tools require a stored refresh token / legacy creds.
 *   4. Scopes: when the login recorded granted scopes, every required scope
 *      must be among them (tools that would only 403 are hidden entirely).
 *
 * Ordering: read -> write -> interactions -> moderation; alphabetical within
 * a domain. The order is stable across restarts (spec: deterministic list).
 */

import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import type { ToolProfile } from "../config/index.js";
import { RedditError } from "../reddit/errors.js";
import type { ToolContext, ToolSpec, ToolDomain } from "./define.js";
import { getMeTool } from "./read/get-me.js";
import { getSubredditTool } from "./read/get-subreddit.js";
import { getSubredditRulesTool } from "./read/get-subreddit-rules.js";
import { listPostsTool } from "./read/list-posts.js";
import { getPostTool } from "./read/get-post.js";
import { getCommentsTool } from "./read/get-comments.js";
import { searchPostsTool } from "./read/search-posts.js";
import { searchSubredditsTool } from "./read/search-subreddits.js";
import { getUserTool } from "./read/get-user.js";
import { getUserContentTool } from "./read/get-user-content.js";
import { getMySubscriptionsTool } from "./read/get-my-subscriptions.js";
import { getMySavedTool } from "./read/get-my-saved.js";
import { getInboxTool } from "./read/get-inbox.js";
import { getFlairOptionsTool } from "./read/get-flair-options.js";
import { submitPostTool } from "./write/submit-post.js";
import { submitCommentTool } from "./write/submit-comment.js";
import { editContentTool } from "./write/edit-content.js";
import { deleteContentTool } from "./write/delete-content.js";
import { sendMessageTool } from "./write/send-message.js";
import { markInboxReadTool } from "./write/mark-inbox-read.js";
import { reportContentTool } from "./write/report-content.js";
import { voteTool } from "./interactions/vote.js";
import { saveTool } from "./interactions/save.js";
import { unsaveTool } from "./interactions/unsave.js";
import { subscribeTool } from "./interactions/subscribe.js";
import { unsubscribeTool } from "./interactions/unsubscribe.js";
import { modListSubredditsTool } from "./moderation/mod-list-subreddits.js";
import { modGetQueueTool } from "./moderation/mod-get-queue.js";
import { modApproveTool } from "./moderation/mod-approve.js";
import { modRemoveTool } from "./moderation/mod-remove.js";
import { modGetLogTool } from "./moderation/mod-get-log.js";
import { modGetBannedTool } from "./moderation/mod-get-banned.js";
import { modBanUserTool } from "./moderation/mod-ban-user.js";
import { modUnbanUserTool } from "./moderation/mod-unban-user.js";
import { modMuteUserTool } from "./moderation/mod-mute-user.js";
import { modModmailListTool } from "./moderation/mod-modmail-list.js";
import { modModmailReplyTool } from "./moderation/mod-modmail-reply.js";
import { modDistinguishTool } from "./moderation/mod-distinguish.js";
import { modSetPostModerationTool } from "./moderation/mod-set-post-moderation.js";

/** All 39 tools in registry order (Appendix A). */
export const ALL_TOOLS: readonly ToolSpec[] = [
  // read (14)
  getMeTool,
  getSubredditTool,
  getSubredditRulesTool,
  listPostsTool,
  getPostTool,
  getCommentsTool,
  searchPostsTool,
  searchSubredditsTool,
  getUserTool,
  getUserContentTool,
  getMySubscriptionsTool,
  getMySavedTool,
  getInboxTool,
  getFlairOptionsTool,
  // write (7)
  submitPostTool,
  submitCommentTool,
  editContentTool,
  deleteContentTool,
  sendMessageTool,
  markInboxReadTool,
  reportContentTool,
  // interactions (5)
  voteTool,
  saveTool,
  unsaveTool,
  subscribeTool,
  unsubscribeTool,
  // moderation (13)
  modListSubredditsTool,
  modGetQueueTool,
  modApproveTool,
  modRemoveTool,
  modGetLogTool,
  modGetBannedTool,
  modBanUserTool,
  modUnbanUserTool,
  modMuteUserTool,
  modModmailListTool,
  modModmailReplyTool,
  modDistinguishTool,
  modSetPostModerationTool,
];

const PROFILE_RANK: Record<ToolProfile, number> = { minimal: 0, standard: 1, full: 2 };
const DOMAIN_ORDER: Record<ToolDomain, number> = { read: 0, write: 1, interactions: 2, moderation: 3 };

export interface ToolAvailabilityInput {
  profile: ToolProfile;
  gates: { write: boolean; interactions: boolean; messages: boolean; mod: boolean };
  userAuthAvailable: boolean;
  grantedScopes?: string[];
}

function gateEnabled(spec: ToolSpec, gates: ToolAvailabilityInput["gates"]): boolean {
  if (spec.gate === undefined) return true;
  return gates[spec.gate];
}

function scopesGranted(spec: ToolSpec, grantedScopes: string[] | undefined): boolean {
  if (grantedScopes === undefined) return true; // scope info unavailable: assume granted
  return spec.requiredScopes.every((scope) => grantedScopes.includes(scope));
}

export function isToolAvailable(spec: ToolSpec, availability: ToolAvailabilityInput): boolean {
  if (PROFILE_RANK[spec.profile] > PROFILE_RANK[availability.profile]) return false;
  if (!gateEnabled(spec, availability.gates)) return false;
  if (spec.requiresUserAuth && !availability.userAuthAvailable) return false;
  if (!scopesGranted(spec, availability.grantedScopes)) return false;
  return true;
}

/** Deterministic ordering: domain blocks, alphabetical inside each domain. */
export function orderTools(tools: readonly ToolSpec[]): ToolSpec[] {
  return [...tools].sort((a, b) => {
    const domainDelta = DOMAIN_ORDER[a.domain] - DOMAIN_ORDER[b.domain];
    if (domainDelta !== 0) return domainDelta;
    return a.name.localeCompare(b.name, "en");
  });
}

/** Filtered, ordered list of exposed tools. */
export function selectTools(availability: ToolAvailabilityInput): ToolSpec[] {
  return orderTools(ALL_TOOLS.filter((tool) => isToolAvailable(tool, availability)));
}

/**
 * Register all selected tools on an McpServer with the runtime wrapper:
 * gate re-checks (config may differ from list time), user-auth checks,
 * safeguards, audit logging, and error taxonomy mapping.
 */
export function registerTools(
  server: McpServer,
  tools: readonly ToolSpec[],
  ctx: ToolContext,
  availability: ToolAvailabilityInput,
): RegisteredTool[] {
  const registered: RegisteredTool[] = [];
  for (const spec of orderTools([...tools])) {
    const tool = server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: spec.inputSchema,
        ...(spec.outputSchema ? { outputSchema: spec.outputSchema } : {}),
        annotations: spec.annotations,
      },
      async (rawInput: Record<string, unknown>) => {
        // Re-validate availability at call time (defense in depth: a client
        // could call a tool listed under an older configuration).
        if (!gateEnabled(spec, availability.gates)) {
          return errorResult(
            spec.gate === undefined
              ? "This tool is disabled by configuration."
              : `This tool is disabled: the ${spec.gate} gate is off. Set REDDIT_ENABLE_${spec.gate.toUpperCase()}=true and restart to enable it.`,
          );
        }
        if (spec.requiresUserAuth && !availability.userAuthAvailable) {
          return errorResult(
            "This tool needs an authorised Reddit user. Run `npm run login`, then restart the server.",
          );
        }

        const startedAt = Date.now();
        const auditArgs = sanitizeArgs(rawInput);
        try {
          if (spec.safeguard) ctx.safeguards.check(spec.safeguard);
          const parsed = spec.inputSchema.parse(rawInput ?? {});
          const ok = await spec.handler(parsed, ctx);
          if (spec.safeguard) ctx.safeguards.record(spec.safeguard);
          if (spec.mutating) {
            await ctx.audit.record({
              timestamp: new Date().toISOString(),
              tool: spec.name,
              user: ctx.username,
              arguments: auditArgs,
              outcome: "success",
              detail: summarizeOk(ok.data),
            });
          }
          ctx.logger.debug({ tool: spec.name, ms: Date.now() - startedAt }, "tool call ok");
          return {
            content: [{ type: "text" as const, text: ok.text }],
            ...(spec.outputSchema ? { structuredContent: ok.data } : {}),
            isError: false,
            resultType: "complete" as const,
          };
        } catch (error) {
          const outcome = error instanceof RedditError ? error : null;
          if (spec.mutating) {
            await ctx.audit.record({
              timestamp: new Date().toISOString(),
              tool: spec.name,
              user: ctx.username,
              arguments: auditArgs,
              outcome: "error",
              errorCode: outcome?.code ?? "UNKNOWN",
            });
          }
          ctx.logger.warn(
            { tool: spec.name, code: outcome?.code, err: error instanceof Error ? error.message : String(error) },
            "tool call failed",
          );
          // Never leak stack traces or raw error internals to the client.
          const message =
            outcome?.toUserMessage() ??
            (error instanceof Error && error.name === "ZodError"
              ? `Invalid arguments: ${error.message}`
              : "Unexpected internal error. The failure was logged server-side; no details are exposed.");
          return errorResult(message);
        }
      },
    );
    registered.push(tool);
  }
  return registered;
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
    resultType: "complete" as const,
  };
}

/** Keep audit arguments bounded (they are written to a local 0600 file). */
function sanitizeArgs(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    if (typeof value === "string") {
      out[key] = value.length > 2_000 ? `${value.slice(0, 2_000)}...[truncated]` : value;
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      out[key] = value;
    } else {
      out[key] = JSON.parse(JSON.stringify(value)) as unknown;
    }
  }
  return out;
}

function summarizeOk(data: unknown): string | undefined {
  if (data === null || typeof data !== "object") return undefined;
  const record = data as Record<string, unknown>;
  if (typeof record.thingId === "string") return record.thingId;
  if (typeof record.subreddit === "string") return `r/${record.subreddit}`;
  return undefined;
}
