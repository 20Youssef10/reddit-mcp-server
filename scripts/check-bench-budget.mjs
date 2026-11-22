/**
 * Enforce the performance budget on the JSON artifacts written by
 * tests/bench/*.bench.ts (via tests/bench/helpers.ts#writeBenchResult).
 *
 * Budget: p95 < 50ms locally. A documented 1.5x multiplier is allowed on CI
 * (shared runners are noisier): effective limit = 75ms when CI is set.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const BASE_BUDGET_MS = 50;
const CI_MULTIPLIER = 1.5;
const isCI = Boolean(process.env.CI);
const budgetMs = BASE_BUDGET_MS * (isCI ? CI_MULTIPLIER : 1);

const dir = path.resolve(process.cwd(), process.env.BENCH_RESULT_DIR ?? "node_modules/.cache/bench");
const required = ["tool-overhead.json", "rate-limit.json"];

if (!existsSync(dir)) {
  console.error(`check-bench-budget: result directory missing: ${dir} (did the bench run?)`);
  process.exit(1);
}

const artifacts = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
const missing = required.filter((name) => !artifacts.includes(name));
if (missing.length > 0) {
  console.error(`check-bench-budget: missing bench artifacts: ${missing.join(", ")} in ${dir}`);
  process.exit(1);
}

/** Percentile from a sorted numeric array (nearest-rank). */
function percentile(sorted, fraction) {
  if (!sorted || sorted.length === 0) return undefined;
  const index = Math.max(0, Math.ceil(fraction * sorted.length) - 1);
  return sorted[Math.min(index, sorted.length - 1)];
}

function p95Of(entry) {
  // Native shape written by the helpers.
  if (typeof entry.p95 === "number") return entry.p95;
  // Also accept Vitest's `writeResult` artifact shape.
  const latency = entry.latency ?? {};
  const samples = latency.samples;
  if (Array.isArray(samples) && samples.length > 0) {
    return percentile([...samples].sort((a, b) => a - b), 0.95);
  }
  return latency.p95;
}

let failed = false;
console.info(`check-bench-budget: p95 budget ${budgetMs}ms (base ${BASE_BUDGET_MS}ms${isCI ? ` x ${CI_MULTIPLIER} CI` : ""})`);
for (const name of artifacts) {
  const file = path.join(dir, name);
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    console.error(`check-bench-budget: cannot parse ${name}: ${error.message}`);
    failed = true;
    continue;
  }
  const p95 = p95Of(data);
  if (typeof p95 !== "number" || !Number.isFinite(p95)) {
    console.error(`check-bench-budget: ${name} has no usable p95 — refusing to pass vacuously.`);
    failed = true;
    continue;
  }
  const ok = p95 <= budgetMs;
  console.info(
    `  ${ok ? "PASS" : "FAIL"} ${name.padEnd(24)} p50=${data.p50?.toFixed(3) ?? "n/a"}ms ` +
      `p95=${p95.toFixed(3)}ms p99=${data.p99?.toFixed(3) ?? "n/a"}ms`,
  );
  if (!ok) failed = true;
}

if (failed) {
  console.error(`check-bench-budget: at least one benchmark exceeded the ${budgetMs}ms p95 budget.`);
  process.exit(1);
}
console.info("check-bench-budget: all benchmarks within budget.");
