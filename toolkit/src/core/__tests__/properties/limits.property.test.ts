import { it, expect } from "bun:test";
import {
  createHttpClient,
  createRuntime,
  defineService,
  defineHttpService,
  defineTool,
  createRuntimeMetrics,
  fromOpenAPI,
} from "../../index.js";
import { prepareBody } from "../../http/body.js";
import { forAll } from "../pbt.js";

const baseUrl = "https://example.test";
it("invalid resource settings fail at startup", () => {
  for (const value of [0, -1, 0.1, NaN, Infinity, 2 ** 53]) {
    for (const key of ["maxConcurrentInvocations", "maxRequestBytes", "maxInputBytes", "timeoutMs"])
      expect(() => createRuntime({ [key]: value })).toThrow();
    expect(() => createHttpClient({ maxRequestBytes: value })).toThrow();
  }
});
it("the runtime counts the exact UTF-8 JSON envelope before auth, validation and dispatch", async () => {
  let calls = 0;
  const tools = defineService({
    operations: [{ name: "measure", inputSchema: { type: "object" }, policy: { mode: "read" } }],
    invoke: () => ({ data: {} }),
  });
  await forAll({ runs: 20, seed: 9043 }, async (rng) => {
    const input = { text: '😁"\n'.repeat(rng.int(1, 100)) };
    const bytes = Buffer.byteLength(JSON.stringify(input));
    for (const n of [bytes - 1, bytes]) {
      const runtime = createRuntime({
        tools,
        maxInputBytes: n,
        auth: {
          mode: "local",
          required: false,
          resolve: async () => {
            calls++;
            return null;
          },
        },
      });
      const before = calls;
      const result = await runtime.invoke({ tool: "measure", input });
      expect(result.ok).toBe(n === bytes);
      if (!result.ok)
        expect(result.error).toMatchObject({ subtype: "payload_too_large", code: 413 });
      expect(calls - before).toBe(Number(result.ok));
    }
  });
});
it("the default runtime admits a burst of 512 and recovers after rejecting the excess", async () => {
  let dispatched = 0;
  const runtime = createRuntime({
    tools: [
      defineTool({
        name: "ping",
        run() {
          dispatched++;
          return { data: null };
        },
      }),
    ],
  });
  const invoke = () => runtime.invoke({ tool: "ping" });
  const results = await Promise.all(Array.from({ length: 513 }, invoke));
  expect(results.filter((result) => result.ok)).toHaveLength(512);
  expect(results.at(-1)).toMatchObject({
    ok: false,
    error: { code: 503, subtype: "capacity_exceeded" },
  });
  expect(dispatched).toBe(512);
  expect((await invoke()).ok).toBe(true);
});

it("an expired handler that ignores abort holds capacity until settlement", async () => {
  const waiting = Promise.withResolvers<void>();
  let calls = 0;
  const metrics = createRuntimeMetrics();
  const runtime = createRuntime({
    plugins: [metrics],
    maxConcurrentInvocations: 1,
    tools: [
      defineTool({
        name: "blocked",
        executionLimit: () => ({ timeoutMs: 25 }),
        async run() {
          calls++;
          await waiting.promise;
          return { data: {} };
        },
      }),
    ],
  });
  const run = () => runtime.invoke({ tool: "blocked" });
  const first = run();
  expect(await run()).toMatchObject({ ok: false, error: { code: 503 } });
  expect(await first).toMatchObject({ ok: false, error: { subtype: "execution_timeout" } });
  expect(await run()).toMatchObject({ ok: false, error: { subtype: "capacity_exceeded" } });
  expect(calls).toBe(1);
  waiting.resolve();
  await Bun.sleep(0);
  expect((await run()).ok).toBe(true);
  expect(metrics.snapshot()).toMatchObject({
    invocations: 4,
    errors: 3,
    overloaded: 2,
    retries: 0,
    errorRate: 0.75,
  });
});
it("a single encoded budget covers filenames, framing and all file segments in previews and sends", async () => {
  const file = { type: "string", format: "binary" };
  const schema = {
    type: "object",
    properties: { files: { type: "array", items: file }, tag: { type: "string" } },
  };
  const tools = fromOpenAPI({
    include: ["send"],
    baseUrl,
    spec: {
      openapi: "3.1.0",
      paths: {
        "/send": {
          post: {
            operationId: "send",
            requestBody: { required: true, content: { "multipart/form-data": { schema } } },
          },
        },
      },
    },
  });
  const blob = Buffer.alloc(524299, 93);
  const input = {
    files: [1, 2].map((i) => ({ filename: i + ".bin", base64: blob.toString("base64") })),
    tag: "中文",
  };
  let size = 0,
    calls = 0;
  const fetch = async (_url: unknown, init?: RequestInit) => {
    calls++;
    const body = Buffer.from(await new Response(init!.body).arrayBuffer());
    size = body.length;
    expect(Number(new Headers(init?.headers).get("content-length"))).toBe(size);
    expect(body.lastIndexOf(blob)).toBeGreaterThan(body.indexOf(blob));
    return Response.json({});
  };
  const request = { tool: "send", input, confirmed: true };
  const initial = await createRuntime({ tools, fetch }).invoke(request);
  if (!initial.ok) throw initial.error;
  expect(size).toBeGreaterThan(blob.length * 2);
  for (const n of [blob.length * 2, size - 1, size]) {
    const runtime = createRuntime({ tools, fetch, maxRequestBytes: n });
    for (const dryRun of [true, false]) {
      const result = await runtime.invoke({ ...request, dryRun });
      expect(result.ok).toBe(n === size);
      if (!result.ok) expect(result.error.subtype).toBe("payload_too_large");
    }
  }
  expect(calls).toBe(2);
});
it("post-plugin limits count bytes, not caller-supplied headers", async () => {
  let calls = 0;
  const client = createHttpClient({
    baseUrl,
    maxRequestBytes: 4,
    fetch: async (_, init) => {
      calls++;
      await new Response(init!.body).arrayBuffer();
      return Response.json({});
    },
  });
  for (const body of ["😀!", { x: 1 }, new URLSearchParams({ x: " " + "hi" }), new Uint8Array(5)]) {
    await expect(
      client.post("/", body, { headers: { "content-length": "1" } }),
    ).rejects.toMatchObject({ subtype: "payload_too_large" });
  }
  expect(calls).toBe(0);
  await client.post("/", "😀");
  expect(calls).toBe(1);
  const form = new FormData();
  form.set("field", "a");
  for (const body of [form, new Blob(["12345"]).stream()]) {
    await expect(client.post("/", body)).rejects.toMatchObject({
      subtype: "payload_too_large",
      code: 413,
      retryable: false,
    });
  }
});
it("metrics count actual redispatches, validation failures and cancellations without variable labels", async () => {
  const metrics = createRuntimeMetrics();
  const tools = defineHttpService({
    baseUrl,
    operations: {
      read: {
        method: "GET",
        path: "/",
        inputSchema: { type: "object", required: ["id"] },
        retries: 1,
      },
    },
  });
  let calls = 0;
  const runtime = createRuntime({
    tools,
    plugins: [metrics],
    auth: {
      mode: "local",
      resolve: async () => ({ subject: "private", token: "first" }),
      refresh: async () => ({ subject: "private", token: "second" }),
    },
    fetch: async () => {
      calls++;
      return Response.json({}, { status: [503, 401, 200][calls - 1] });
    },
  });
  expect(
    (await runtime.invoke({ tool: "read", traceId: "private", input: { id: "private" } })).ok,
  ).toBe(true);
  expect((await runtime.invoke({ tool: "read" })).ok).toBe(false);
  expect((await runtime.invoke({ tool: "private", signal: AbortSignal.abort() })).ok).toBe(false);
  const snapshot = metrics.snapshot();
  expect(snapshot).toMatchObject({ invocations: 3, retries: 2, errors: 2, errorRate: 2 / 3 });
  expect(snapshot.durationSeconds).toBeGreaterThan(0);
  expect(snapshot.buckets.at(-1)?.count).toBe(3);
  const text = metrics.prometheus();
  expect(text).toContain("ai_kit_retries_total 2\n");
  expect(text).toContain('ai_kit_invocation_duration_seconds_bucket{le="+Inf"} 3\n');
  expect(text).not.toContain("private");
});

it("binary request limits count only the selected view and shared bytes are copied before fetch", async () => {
  await forAll({ runs: 24, seed: 5411 }, (rng) => {
    const offset = rng.int(1, 16),
      size = rng.int(1, 100);
    for (const backing of [
      new ArrayBuffer(offset + size + 8),
      new SharedArrayBuffer(offset + size + 8),
    ]) {
      const bytes = new Uint8Array(backing, offset, size).fill(42);
      expect(() => prepareBody(bytes, {}, size - 1)).toThrow();
      const body = prepareBody(bytes, {}, size);
      if (!(body instanceof Uint8Array)) throw new Error("Expected binary request body");
      expect(body.buffer).toBeInstanceOf(ArrayBuffer);
      expect([...body]).toEqual([...bytes]);
      if (backing instanceof ArrayBuffer) expect(body).toBe(bytes);
      else {
        bytes.fill(0);
        expect(body[0]).toBe(42);
      }
    }
  });
});
