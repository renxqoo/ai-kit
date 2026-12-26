import { expect, it } from "bun:test";
import { join } from "node:path";

it("the MCP load driver isolates levels and counts only completed measured calls", () => {
  const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "bench-mcp.ts")], {
    timeout: 15000,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      MCP_BENCH_CALLS: "19",
      MCP_BENCH_CONCURRENCY: "2,8",
      MCP_BENCH_STATEFUL: "1",
      MCP_BENCH_DELAY_MS: "5",
      MCP_BENCH_POOL: "2",
    },
  });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  const rows = child.stdout
    .toString()
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  expect(rows.map((row) => row.concurrency)).toEqual([2, 8]);
  for (const row of rows) {
    expect(row).toMatchObject({ handled: 19, calls: 19, stateful: true, poolSize: 2, delayMs: 5 });
    expect(row.peak).toBeLessThanOrEqual(row.concurrency);
    expect(row.peak).toBeGreaterThan(1);
    expect(row.callsPerSecond).toBeGreaterThan(0);
    expect(row.p95Ms).toBeGreaterThanOrEqual(row.p50Ms);
    expect(row.p99Ms).toBeGreaterThanOrEqual(row.p95Ms);
  }
}, 20000);
