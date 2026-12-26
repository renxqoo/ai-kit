import type { RuntimePlugin } from "./types.js";

const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

/** Constant-space metrics. No per-tool, tenant, request or error message labels. */
export function createRuntimeMetrics() {
  let invocations = 0,
    errors = 0,
    retries = 0,
    overloaded = 0,
    durationSeconds = 0;
  const buckets = bounds.map(() => 0);
  const histogram = "ai_kit_invocation_duration_seconds";

  function snapshot() {
    return {
      invocations,
      errors,
      retries,
      overloaded,
      durationSeconds,
      errorRate: invocations ? errors / invocations : 0,
      buckets: bounds.map((le, index) => ({ le, count: buckets[index]! })),
    };
  }
  function prometheus() {
    const counters = {
      invocations,
      invocation_errors: errors,
      retries,
      capacity_rejections: overloaded,
    };
    const lines = Object.entries(counters).flatMap(([key, value]) => {
      const name = "ai_kit_" + key + "_total";
      return ["# TYPE " + name + " counter", name + " " + value];
    });
    lines.push("# TYPE " + histogram + " histogram");
    for (const { le, count } of snapshot().buckets)
      lines.push(histogram + '_bucket{le="' + le + '"} ' + count);
    lines.push(
      histogram + '_bucket{le="+Inf"} ' + invocations,
      histogram + "_sum " + durationSeconds,
      histogram + "_count " + invocations,
    );
    return lines.join("\n") + "\n";
  }

  const onSettled: NonNullable<RuntimePlugin["onSettled"]> = (record) => {
    invocations++;
    if (!record.ok) errors++;
    if (record.error?.subtype === "capacity_exceeded") overloaded++;
    retries += Math.max(0, record.attempts - 1);
    const seconds = record.durationMs / 1000;
    durationSeconds += seconds;
    for (const [index, bound] of bounds.entries()) if (seconds <= bound) buckets[index]!++;
  };
  return { name: "metrics", onSettled, snapshot, prometheus };
}
