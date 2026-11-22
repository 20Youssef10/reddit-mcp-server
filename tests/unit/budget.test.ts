import { describe, expect, it } from "vitest";
import { applyByteBudget, budgetCommentTree, jsonSize } from "../../src/services/budget.js";
import type { Comment } from "../../src/reddit/port.js";
import { loadConfig } from "../../src/config/index.js";

function comment(id: string, replies: Comment[] = []): Comment {
  return {
    id: `t1_${id}`,
    postId: "t3_post",
    author: "u",
    body: "body",
    score: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    edited: false,
    isSubmitter: false,
    distinguished: undefined,
    stickied: false,
    replies,
    omittedReplies: 0,
  };
}

describe("output budgets (FR-09, §8.3)", () => {
  const config = loadConfig({});

  it("applyByteBudget keeps items under the byte cap and marks truncation", () => {
    const items = Array.from({ length: 50 }, (_unused, i) => ({ payload: "x".repeat(1_000), index: i }));
    const result = applyByteBudget(items, 10_000, jsonSize);
    expect(result.truncated).toBe(true);
    expect(result.items.length).toBeLessThan(50);
    expect(result.items.length).toBeGreaterThan(0);
    const total = jsonSize(result.items);
    expect(total).toBeLessThanOrEqual(10_000 + jsonSize(items[0]));
  });

  it("applyByteBudget keeps at least one item even when over budget", () => {
    const big = [{ blob: "y".repeat(100_000) }];
    const result = applyByteBudget(big, 100, jsonSize);
    expect(result.items.length).toBe(1);
    expect(result.truncated).toBe(false);
  });

  it("budgetCommentTree enforces the comment cap and counts omissions", () => {
    const tree = [
      comment("a", [comment("a1"), comment("a2")]),
      comment("b", [comment("b1")]),
      comment("c"),
      comment("d"),
    ];
    const result = budgetCommentTree(tree, 4, 500);
    expect(result.included).toBe(4);
    expect(result.omitted).toBe(3); // a2? no: a,a1,a2,b = 4 included; b1,c,d = 3 omitted
    expect(result.comments[0]!.replies.length).toBeGreaterThanOrEqual(1);
  });

  it("budgetCommentTree truncates long bodies with a marker", () => {
    const long = comment("x");
    long.body = "z".repeat(1_000);
    const result = budgetCommentTree([long], 10, 100);
    expect(result.comments[0]!.body).toContain("[truncated]");
    expect(result.comments[0]!.body.length).toBeLessThanOrEqual(100);
    expect(result.truncatedBody).toBe(true);
  });

  it("deep-loaded 'more' children are still capped by comment limit and byte budget (C2)", () => {
    // Simulate the tree after /api/morechildren children were merged in.
    const merged = [
      comment("visible", [comment("loaded1"), comment("loaded2"), comment("loaded3")]),
      ...Array.from({ length: 120 }, (_unused, i) => comment(`more${i}`)),
    ];
    const capped = budgetCommentTree(merged, config.budgets.commentDefaultLimit, config.budgets.bodyMaxChars);
    expect(capped.included).toBe(config.budgets.commentDefaultLimit);
    expect(capped.omitted).toBeGreaterThan(0);

    const oversized = merged.map((node) => ({ ...node, body: node.body.repeat(200) }));
    const byteCapped = applyByteBudget(oversized, 2_000, jsonSize);
    expect(byteCapped.truncated).toBe(true);
    expect(jsonSize(byteCapped.items)).toBeLessThan(jsonSize(oversized));
  });

  it("defaults match the plan's §8.3 budgets", () => {
    expect(config.budgets.listingDefaultLimit).toBe(25);
    expect(config.budgets.listingMaxLimit).toBe(100);
    expect(config.budgets.commentDefaultLimit).toBe(100);
    expect(config.budgets.commentDefaultDepth).toBe(6);
    expect(config.budgets.bodyMaxChars).toBe(500);
    expect(config.budgets.structuredMaxBytes).toBe(32_768);
  });
});
