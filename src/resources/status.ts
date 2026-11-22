/**
 * `reddit://status` resource (P2-12): a secret-free availability snapshot.
 *
 * Returns exactly the same availability data that drives the server
 * instructions (`availabilitySnapshot()` in the registry) plus effective
 * budgets and the server version. It performs NO Reddit call and exposes NO
 * secret: scopes are reported as a COUNT only, never as values; no token,
 * credential, audit path or user identity is included.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { APP_VERSION, type BudgetSettings } from "../config/index.js";
import { availabilitySnapshot, type ToolAvailabilityInput } from "../tools/registry.js";

export const STATUS_RESOURCE_URI = "reddit://status" as const;

export interface StatusSnapshot extends ReturnType<typeof availabilitySnapshot> {
  serverVersion: string;
  budgets: BudgetSettings;
}

/** Pure, deterministic, secret-free snapshot used by the resource handler. */
export function statusSnapshot(
  availability: ToolAvailabilityInput,
  budgets: BudgetSettings,
): StatusSnapshot {
  return {
    serverVersion: APP_VERSION,
    ...availabilitySnapshot(availability),
    budgets: { ...budgets },
  };
}

/**
 * Register the status resource on an McpServer. The SDK emits the given
 * `cacheHint` as real `ttlMs`/`cacheScope` fields on modern-era
 * `resources/read` results (unlike tools/call, resources/read IS a cacheable
 * verb in SEP-2549).
 */
export function registerStatusResource(
  server: McpServer,
  availability: ToolAvailabilityInput,
  budgets: BudgetSettings,
) {
  return server.registerResource(
    "reddit-status",
    STATUS_RESOURCE_URI,
    {
      title: "Reddit MCP server status",
      description:
        "Secret-free server availability snapshot: profile, feature gates, auth presence, granted-scope count, output budgets and server version. No Reddit API call is made.",
      mimeType: "application/json",
      cacheHint: { ttlMs: 5_000, cacheScope: "private" },
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(statusSnapshot(availability, budgets), null, 2),
        },
      ],
    }),
  );
}
