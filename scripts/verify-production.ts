import assert from "node:assert/strict";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHistogram } from "node:perf_hooks";
import {
  createRuntime,
  createRuntimeMetrics,
  fromOpenAPI,
  uploadFile,
} from "../toolkit/src/index.js";

const mib = 1024 * 1024;
function setting(key: string, fallback: number) {
  const n = Number(process.env[key] ?? fallback);
  assert(Number.isSafeInteger(n) && n > 0, key + " must be a positive integer");
  return n;
}

// Separate heaps, HTTP pools and high-water marks for every load level.
const levels = process.argv.includes("--bench")
  ? [
      { workers: "32", files: "1" },
      { workers: "128", files: "1" },
      { workers: "512", files: "1" },
      { workers: "512", files: "512" },
    ]
  : process.env.SOAK_CONCURRENCY?.split(",").map((workers) => ({
      workers,
      files: process.env.SOAK_SOURCES ?? "1",
    }));
if (levels && levels.length > 1) {
  for (const { workers, files } of levels) {
    const run = Bun.spawnSync([process.execPath, import.meta.path], {
      env: { ...process.env, SOAK_CONCURRENCY: workers, SOAK_SOURCES: files },
      stdout: "inherit",
      stderr: "inherit",
    });
    if (!run.success) process.exit(run.exitCode || 1);
  }
  process.exit(0);
}
const seconds = setting("SOAK_SECONDS", 10);
const concurrency = setting("SOAK_CONCURRENCY", 32);
const uploads = process.env.SOAK_UPLOADS === undefined ? undefined : setting("SOAK_UPLOADS", 0);
assert(uploads === undefined || uploads >= concurrency, "SOAK_UPLOADS must cover every worker");
const mode = process.env.SOAK_MODE ?? "http";
assert(mode === "http" || mode === "drain", "SOAK_MODE must be http or drain");
const size = setting("SOAK_FILE_MIB", 17) * mib;
const sources = setting("SOAK_SOURCES", 1);
assert(sources <= concurrency, "SOAK_SOURCES must not exceed the worker count");
const maxRss = setting("SOAK_MAX_RSS_MIB", 768) * mib;
const maxGrowth = setting("SOAK_MAX_GROWTH_MIB", 256) * mib;
const binary = { type: "string", format: "binary" };
const route = (operationId: string, type: string, schema: object) => ({
  post: { operationId, requestBody: { required: true, content: { [type]: { schema } } } },
});
let active = 0,
  peak = 0,
  received = 0,
  completed = 0,
  peakRss = 0;
const sample = () => {
  peakRss = Math.max(peakRss, process.memoryUsage.rss());
};
async function drain(url: string, headers: Headers, stream: ReadableStream<Uint8Array>) {
  active++;
  peak = Math.max(peak, active);
  try {
    const raw = new URL(url).pathname === "/raw";
    const reader = stream.getReader();
    let bytes = 0,
      magic = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!magic) magic = value.includes(239);
      bytes += value.byteLength;
    }
    const declared = headers.get("content-length");
    if (
      !magic ||
      (declared !== null && Number(declared) !== bytes) ||
      (raw ? bytes !== size : bytes <= size || bytes > size + 4096)
    )
      return new Response("incomplete upload", { status: 422 });
    completed++;
    received += bytes;
    return Response.json({ bytes });
  } finally {
    active--;
  }
}
const server =
  mode === "http"
    ? Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        maxRequestBodySize: size + 4096,
        fetch: (req) => drain(req.url, req.headers, req.body!),
      })
    : undefined;
const dir = mkdtempSync(join(tmpdir(), "ai-kit-soak-"));
const sampler = setInterval(sample, 20);
try {
  const files = Array.from({ length: sources }, (_, i) => {
    const path = join(dir, "payload-" + i + ".bin");
    writeFileSync(path, Buffer.from([239, 1, 2, 3]));
    truncateSync(path, size);
    return uploadFile(path);
  });
  const metrics = createRuntimeMetrics();
  const tools = fromOpenAPI({
    baseUrl: server?.url.href ?? "http://127.0.0.1",
    include: ["raw", "form"],
    spec: {
      openapi: "3.1.0",
      paths: {
        "/raw": route("raw", "application/octet-stream", binary),
        "/form": route("form", "multipart/form-data", {
          type: "object",
          required: ["file"],
          properties: { file: binary },
        }),
      },
    },
  });
  const runtime = createRuntime({
    tools,
    maxConcurrentInvocations: concurrency,
    maxRequestBytes: size + 4096,
    plugins: [metrics],
    fetch: server
      ? undefined
      : (url, init) =>
          drain(String(url), new Headers(init?.headers), init!.body as ReadableStream<Uint8Array>),
  });
  const latency = createHistogram();
  const invoke = async (i: number, worker: number) => {
    const result = await runtime.invoke({
      tool: i % 2 ? "form" : "raw",
      confirmed: true,
      input: { file: files[worker % sources]! },
    });
    if (!result.ok) throw result.error;
  };
  const workers = async (run: (worker: number) => Promise<void>) => {
    const results = await Promise.allSettled(Array.from({ length: concurrency }, (_, i) => run(i)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  };
  let issued = 0;
  await workers(async (worker) => {
    await invoke(issued++, worker);
    await invoke(issued++, worker);
  });
  sample();
  const warmRss = process.memoryUsage.rss();
  const warmCount = completed;
  const warmBytes = received;
  peak = 0;
  issued = 0;
  const cpu = process.cpuUsage();
  const start = performance.now();
  const until = start + seconds * 1000;
  let stopping = false;
  // Each worker immediately replaces its completed request. Stop admission
  // at the time or count limit, and include the last in-flight requests in timing.
  await workers(async (worker) => {
    try {
      while (!stopping && (uploads === undefined ? performance.now() < until : issued < uploads)) {
        assert(peakRss <= maxRss, "Peak RSS exceeded " + maxRss + " bytes");
        const before = performance.now();
        await invoke(issued++, worker);
        latency.record(Math.max(1, Math.round((performance.now() - before) * 1000)));
      }
    } catch (error) {
      stopping = true;
      throw error;
    }
  });
  const elapsedSeconds = (performance.now() - start) / 1000;
  const used = process.cpuUsage(cpu);
  sample();
  const growth = process.memoryUsage.rss() - warmRss;
  const { invocations, errors, retries } = metrics.snapshot();
  const count = completed - warmCount;
  const measuredMiB = (received - warmBytes) / mib;
  const rounded = (n: number) => Number(n.toFixed(2));
  console.log(
    JSON.stringify({
      mode,
      seconds: Number(elapsedSeconds.toFixed(4)),
      concurrency,
      peak,
      fileMiB: size / mib,
      sources,
      measuredUploads: count,
      measuredMiB: rounded(measuredMiB),
      uploadsPerSecond: rounded(count / elapsedSeconds),
      mibPerSecond: rounded(measuredMiB / elapsedSeconds),
      p50Ms: rounded(latency.percentile(50) / 1000),
      p95Ms: rounded(latency.percentile(95) / 1000),
      p99Ms: rounded(latency.percentile(99) / 1000),
      cpuMsPerUpload: rounded((used.user + used.system) / 1000 / count),
      invocations,
      errors,
      retries,
      uploadedMiB: Math.round(received / mib),
      peakRssMiB: Math.round(peakRss / mib),
      growthMiB: Math.round(growth / mib),
    }),
  );
  assert.equal(completed, invocations);
  assert.equal(count, uploads ?? issued);
  assert.equal(latency.count, count);
  assert.equal(errors + retries + active, 0);
  assert(peak <= concurrency && peak >= Math.min(concurrency, 2), "Unexpected backend concurrency");
  assert(peakRss <= maxRss, "Peak RSS exceeded " + maxRss + " bytes");
  assert(growth <= maxGrowth, "RSS growth exceeded " + maxGrowth + " bytes");
} finally {
  clearInterval(sampler);
  await server?.stop(true);
  rmSync(dir, { recursive: true, force: true });
}
