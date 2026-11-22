/**
 * Request-scoped OAuth/gate context for 403 classification (security F-04).
 *
 * One adapter instance serves every tool in a process. Publishing each call's
 * scope onto a shared mutable object let a slow tool's HTTP 403 be classified
 * with a different concurrent tool's scope/gate. Node AsyncLocalStorage ties
 * the scope to the async execution of the individual tool call instead, so
 * concurrent calls with different scopes cannot cross-talk.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export interface RequestScope {
  requiredScopes: readonly string[];
  gate?: string;
}

const scopeStorage = new AsyncLocalStorage<RequestScope>();

/** Run `fn` with `scope` bound to the current async context. */
export function runWithScope<T>(scope: RequestScope, fn: () => T): T {
  return scopeStorage.run(scope, fn);
}

/** The scope of the currently executing tool call, when inside one. */
export function getScope(): RequestScope | undefined {
  return scopeStorage.getStore();
}
