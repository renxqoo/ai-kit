import assert from "node:assert/strict";
import { createHistogram } from "node:perf_hooks";
import { createRuntime, defineTool } from "../toolkit/src/index.js";
import { createMcpClient, serveMcp } from "../toolkit/src/mcp/index.js";
import { z } from "zod";

function setting(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  assert(Number.isSafeInteger(value) && value > 0, name + " must be a positive integer");
  return value;
}
const levels = (process.env.MCP_BENCH_CONCURRENCY ?? "32,128,256,512").split(",");
if (levels.length > 1) {
  for (const level of levels) {
    const child = Bun.spawnSync([process.execPath, import.meta.path], {
      env: { ...process.env, MCP_BENCH_CONCURRENCY: level },
      stdout: "inherit",
      stderr: "inherit",
    });
    if (!child.success) process.exit(child.exitCode || 1);
  }
  process.exit(0);
}
const concurrency = setting("MCP_BENCH_CONCURRENCY", 32);
const calls = setting("MCP_BENCH_CALLS", 4096);
const poolSize = setting("MCP_BENCH_POOL", 1);
const delayMs = setting("MCP_BENCH_DELAY_MS", 1);
const stateful = process.env.MCP_BENCH_STATEFUL === "1";
assert(calls >= concurrency, "MCP_BENCH_CALLS must cover every worker");
const maxRss = setting("MCP_BENCH_MAX_RSS_MIB", 768);
let peakRss = 0,
  active = 0,
  peak = 0,
  handled = 0;
const sample = () => {
  peakRss = Math.max(peakRss, process.memoryUsage.rss());
};
const timer = setInterval(sample, 20);
const echo = defineTool({
  name: "bench.echo",
  input: z.object({ id: z.number().int() }),
  async run(_, input) {
    peak = Math.max(++active, peak);
    try {
      await Bun.sleep(delayMs);
      handled++;
      return { data: input };
    } finally {
      active--;
    }
  },
});
const server = await serveMcp({
  name: "bench",
  runtime: createRuntime({ tools: [echo], maxConcurrentInvocations: concurrency }),
  port: 0,
  stateful,
  maxConcurrentRequests: concurrency,
});
try {
  const client = await createMcpClient({
    url: server.url,
    poolSize,
    maxConcurrentRequests: concurrency,
  });
  try {
    assert.equal((await client.listTools())[0]?.name, "bench_echo");
    async function run(total: number) {
      let issued = 0;
      const histogram = createHistogram();
      const results = await Promise.allSettled(
        Array.from({ length: concurrency }, async () => {
          while (issued < total) {
            const id = issued++;
            const start = performance.now();
            const result = await client.callTool("bench_echo", { id });
            histogram.record(Math.max(1, Math.round((performance.now() - start) * 1000)));
            assert(!result.isError);
            assert.deepEqual(result.structuredContent?.data, { id });
          }
        }),
      );
      for (const result of results) if (result.status === "rejected") throw result.reason;
      assert.equal(histogram.count, total);
      return histogram;
    }
    await run(2 * concurrency);
    sample();
    const baseline = process.memoryUsage.rss();
    handled = peak = 0;
    const cpu = process.cpuUsage();
    const start = performance.now();
    const times = await run(calls);
    const seconds = (performance.now() - start) / 1000;
    const used = process.cpuUsage(cpu);
    sample();
    const growthMiB = (process.memoryUsage.rss() - baseline) / 1048576;
    const peakRssMiB = peakRss / 1048576;
    const n = (v: number) => Number(v.toFixed(2));
    console.log(
      JSON.stringify({
        concurrency,
        peak,
        poolSize,
        stateful,
        delayMs,
        calls,
        handled,
        callsPerSecond: n(calls / seconds),
        p50Ms: n(times.percentile(50) / 1000),
        p95Ms: n(times.percentile(95) / 1000),
        p99Ms: n(times.percentile(99) / 1000),
        cpuMsPerCall: n((used.user + used.system) / 1000 / calls),
        peakRssMiB: n(peakRssMiB),
        growthMiB: n(growthMiB),
      }),
    );
    assert.equal(handled, calls);
    assert.equal(active, 0);
    assert(peak <= concurrency && peak >= Math.min(2, concurrency));
    assert(peakRssMiB <= maxRss, "MCP peak RSS exceeded budget");
    assert(growthMiB <= setting("MCP_BENCH_MAX_GROWTH_MIB", 256), "MCP RSS growth exceeded budget");
  } finally {
    await client.close();
  }
} finally {
  clearInterval(timer);
  await server.close();
}
