/**
 * Output budgets (plan FR-09, §8.3): hard caps that keep tool results inside
 * the client's context window. Every listing tool and the comment tree apply
 * these before returning; truncation is always marked.
 */

import type { BudgetSettings } from "../config/index.js";
import type { Comment } from "../reddit/port.js";

export interface BudgetOutcome<T> {
  items: T[];
  truncated: boolean;
}

/**
 * Trim an array of items down to a byte budget for the structured output.
 * Keeps at least one item (even if over budget) so the caller always sees data.
 */
export function applyByteBudget<T>(
  items: T[],
  budgetBytes: number,
  measure: (item: T) => number,
): BudgetOutcome<T> {
  let total = 2; // JSON array brackets
  const kept: T[] = [];
  for (const item of items) {
    const size = measure(item) + 1; // comma
    if (kept.length > 0 && total + size > budgetBytes) {
      return { items: kept, truncated: true };
    }
    kept.push(item);
    total += size;
  }
  return { items: kept, truncated: false };
}

export function jsonSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
}

/**
 * Walk a comment tree enforcing the comment-count budget; counts everything
 * dropped so the result can carry an omission note.
 */
export interface CommentBudgetResult {
  comments: Comment[];
  included: number;
  omitted: number;
  truncatedBody: boolean;
}

export function budgetCommentTree(
  comments: Comment[],
  maxComments: number,
  maxBodyChars: number,
): CommentBudgetResult {
  let included = 0;
  let omitted = 0;
  let truncatedBody = false;

  const walk = (nodes: Comment[]): Comment[] => {
    const out: Comment[] = [];
    for (const node of nodes) {
      if (included >= maxComments) {
        omitted += countTree(node);
        continue;
      }
      included += 1;
      let body = node.body;
      if (body.length > maxBodyChars) {
        const marker = " [truncated]";
        body = `${body.slice(0, Math.max(0, maxBodyChars - marker.length))}${marker}`;
        truncatedBody = true;
      }
      const replies = walk(node.replies);
      out.push({ ...node, body, replies });
    }
    return out;
  };

  const budgeted = walk(comments);
  return { comments: budgeted, included, omitted, truncatedBody };
}

function countTree(node: Comment): number {
  return 1 + node.replies.reduce((sum, child) => sum + countTree(child), 0);
}

/** Summarise the budget settings for docs/tests. */
export function describeBudgets(b: BudgetSettings): string {
  return `listings<=${b.listingMaxLimit} comments<=${b.commentMaxLimit}@depth${b.commentMaxDepth} body<=${b.bodyMaxChars}c out<=${b.structuredMaxBytes}B`;
}
