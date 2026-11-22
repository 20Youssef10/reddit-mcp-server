/**
 * Per-process serialization lock for safeguarded mutations (security F-01).
 *
 * The MCP SDK dispatches tool calls fire-and-forget, so two concurrent calls to
 * a capped tool could both observe a clean budget in `safeguards.check()`,
 * both await their handlers, and both call `record()` — bypassing the hourly
 * cap and the minimum-interval spacing (a TOCTOU race).
 *
 * `withMutationLock` appends a task to a single module-level promise chain so
 * the entire `check -> handler -> record` sequence of one guarded call settles
 * before the next one starts. The chain is keep-alive (it never rejects), so a
 * failure in one call can never poison later calls. A failed or blocked call
 * never reaches `record()` in the registry, so no budget is consumed for it.
 */

let tail: Promise<unknown> = Promise.resolve();

/**
 * Run `task` after every previously enqueued task has settled. The returned
 * promise resolves/rejects with `task`'s outcome; the shared chain itself
 * always stays resolved.
 */
export function withMutationLock<T>(task: () => Promise<T>): Promise<T> {
  // `then(task, task)` runs the task regardless of how the previous tail
  // settled; `tail` below is normalized so the rejection branch is defensive.
  const result = tail.then(task, task);
  tail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
