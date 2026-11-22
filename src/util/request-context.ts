/**
 * Request-scoped context (security F-04 + Stage 6 foundation).
 *
 * One adapter instance serves every tool in a process. Publishing each call's
 * scope onto a shared mutable object let a slow tool's HTTP 403 be classified
 * with a different concurrent tool's scope/gate. Node AsyncLocalStorage ties
 * the scope to the async execution of the individual tool call instead, so
 * concurrent calls with different scopes cannot cross-talk.
 *
 * Stage 6 extends the same store with the authenticated Principal. Stdio calls
 * have no principal; the HTTP transport will bind one via `runWithContext`.
 * `runWithScope` / `getScope` remain as backward-compatible wrappers so the
 * adapter fallback and the existing tool registry keep working unchanged.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Principal } from "../auth/principal.js";

export interface RequestScope {
  requiredScopes: readonly string[];
  gate?: string;
}

export interface RequestContext {
  scope: RequestScope;
  principal?: Principal;
}

const contextStorage = new AsyncLocalStorage<RequestContext>();

/** Run `fn` with full request context bound to the current async execution. */
export function runWithContext<T>(context: RequestContext, fn: () => T): T {
  return contextStorage.run(context, fn);
}

/** The full context of the currently executing request, when inside one. */
export function getContext(): RequestContext | undefined {
  return contextStorage.getStore();
}

/** Run `fn` with `scope` bound, preserving any principal from an outer context. */
export function runWithScope<T>(scope: RequestScope, fn: () => T): T {
  const current = contextStorage.getStore();
  return contextStorage.run({ scope, principal: current?.principal }, fn);
}

/** The scope of the currently executing tool call, when inside one. */
export function getScope(): RequestScope | undefined {
  return getContext()?.scope;
}

/** The authenticated principal, when the request arrived over an authenticated transport. */
export function getPrincipal(): Principal | undefined {
  return getContext()?.principal;
}
