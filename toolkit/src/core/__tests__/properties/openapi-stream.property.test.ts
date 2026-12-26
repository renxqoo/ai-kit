import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCli,
  createHttpClient,
  createRuntime,
  fromOpenAPI,
  parseToolArguments,
  uploadFile,
} from "../../../index.js";
import { streamBody } from "../../tool/upload-body.js";

const file = { type: "string", format: "binary" };
const post = (type: string, operationId: string, schema: object) => ({
  post: { operationId, requestBody: { required: true, content: { [type]: { schema } } } },
});
const spec = {
  openapi: "3.1.0",
  paths: {
    "/raw": post("application/octet-stream", "raw", file),
    "/form": post("multipart/form-data", "form", {
      type: "object",
      properties: { file, label: { type: "string" } },
      required: ["file"],
    }),
  },
};
const makeTools = (baseUrl = "https://example.test") =>
  fromOpenAPI({ spec, include: ["raw", "form"], baseUrl });
const sink = { write(_s: string) {} };
const io = { stdout: sink, stderr: sink };
async function tempFile(run: (path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "tool-stream-"));
  try {
    const path = join(dir, "example data.bin");
    writeFileSync(path, Buffer.from([0, 1, 127, 128, 255]));
    await run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("local files above the JSON limit reach the server in bounded chunks, with preview and cancellation independent of size", () =>
  tempFile(async (path) => {
    const size = 17 * 1024 * 1024 + 1;
    truncateSync(path, size);
    const observed: { length: number; first: number[]; max: number }[] = [];
    const tools = makeTools();
    const runtime = createRuntime({
      tools,
      fetch: async (url, init) => {
        const stream = init!.body as ReadableStream<Uint8Array>;
        const reader = stream.getReader();
        const first = await reader.read();
        const report = {
          length: first.value!.length,
          first: [...first.value!.slice(0, 5)],
          max: first.value!.length,
        };
        observed.push(report);
        if (String(url).endsWith("/form")) await reader.cancel();
        else
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            report.length += value.length;
            report.max = Math.max(report.max, value.length);
          }
        return Response.json({});
      },
    });
    const cli = createCli({ name: "test", runtime });
    for (const name of ["raw", "form"]) {
      const flags = [name, "--file", "@" + path, "--json"];
      expect(await cli.execute([...flags, "--dry-run"], io)).toBe(0);
    }
    expect(observed).toEqual([]);
    for (const name of ["raw", "form"])
      expect(await cli.execute([name, "--file", "@" + path, "--yes", "--json"], io)).toBe(0);
    expect(observed).toHaveLength(2);
    expect(observed[0]).toMatchObject({ length: size, first: [0, 1, 127, 128, 255] });
    for (const { max } of observed) expect(max).toBeLessThanOrEqual(512 * 1024);
  }));

it("raw and multipart files round-trip through an actual loopback HTTP server", () =>
  tempFile(async (path) => {
    const received: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (new URL(req.url).pathname === "/raw")
          received.push([...new Uint8Array(await req.arrayBuffer())]);
        else {
          const data = await req.formData();
          const upload = data.get("file") as File;
          received.push({
            name: upload.name,
            label: data.get("label"),
            bytes: [...new Uint8Array(await upload.arrayBuffer())],
          });
        }
        return Response.json({});
      },
    });
    try {
      const tools = makeTools(server.url.href);
      const cli = createCli({ name: "example", tools });
      for (const bytes of [[0, 1, 127, 128, 255], []]) {
        writeFileSync(path, Buffer.from(bytes));
        expect(await cli.execute(["raw", "--yes", "--file", "@" + path], io)).toBe(0);
        expect(
          await cli.execute(["form", "--yes", "--file", "@" + path, "--label", "文 + &"], io),
        ).toBe(0);
        expect(received.splice(0)).toEqual([
          bytes,
          { name: "example data.bin", label: "文 + &", bytes },
        ]);
      }
    } finally {
      await server.stop(true);
    }
  }));

it("parsing a local file captures its identity, never its path or bytes in serializable input", () =>
  tempFile(async (path) => {
    const tools = makeTools();
    const { input } = await parseToolArguments(tools[0]!.descriptor, ["--file", "@" + path]);
    expect(JSON.stringify(input)).not.toContain(path);
    expect(JSON.stringify(input)).not.toContain("base64");
    const requests: unknown[] = [];
    const runtime = createRuntime({
      tools,
      fetch: async (_, init) => {
        requests.push(init);
        return Response.json({});
      },
    });
    const execute = (value: object) =>
      runtime.invoke({ tool: "raw", input: value as Record<string, unknown>, confirmed: true });
    expect(await execute(JSON.parse(JSON.stringify(input)))).toMatchObject({
      ok: false,
      error: { subtype: "invalid_argument" },
    });
    writeFileSync(path, "different content");
    expect(await execute(input)).toMatchObject({
      ok: false,
      error: { subtype: "invalid_argument" },
    });
    expect(requests).toHaveLength(0);
  }));

it("SDK retries reopen the original file under the same key and refuse a changed source", () =>
  tempFile(async (path) => {
    for (const change of [false, true]) {
      const attempts: unknown[] = [];
      const tools = fromOpenAPI({
        spec,
        include: ["form"],
        baseUrl: "https://example.test",
        auth: { type: "oauth" },
        overrides: {
          form: {
            policy: {
              mode: "write",
              confirmation: "required",
              idempotency: "required",
              retryOn401: true,
            },
          },
        },
      });
      const identity = { subject: "test", token: "old", scopes: [] };
      const runtime = createRuntime({
        tools,
        auth: {
          mode: "local",
          resolve: async () => identity,
          refresh: async () => {
            if (change) writeFileSync(path, "updated");
            return { ...identity, token: "fresh" };
          },
        },
        fetch: async (url, init) => {
          const req = new Request(String(url), init);
          const part = (await req.formData()).get("file") as File;
          attempts.push([
            req.headers.get("idempotency-key"),
            req.headers.get("authorization"),
            part.type,
            [...new Uint8Array(await part.arrayBuffer())],
          ]);
          return attempts.length === 1 ? new Response(null, { status: 401 }) : Response.json({});
        },
      });
      const result = await runtime.invoke({
        tool: "form",
        input: { file: uploadFile(path, "image/png") },
        confirmed: true,
        idempotencyKey: "same",
      });
      expect(result.ok).toBe(!change);
      expect(attempts).toEqual(
        (change ? ["old"] : ["old", "fresh"]).map((token) => [
          "same",
          "Bearer " + token,
          "image/png",
          [0, 1, 127, 128, 255],
        ]),
      );
      if (change) expect(result).toMatchObject({ error: { subtype: "invalid_argument" } });
    }
  }));

it("a file modified between pulls stops the stream instead of splicing versions", () =>
  tempFile(async (path) => {
    truncateSync(path, 1024 * 1024);
    let observed = false;
    const runtime = createRuntime({
      tools: makeTools(),
      fetch: async (_, init) => {
        const reader = (init!.body as ReadableStream<Uint8Array>).getReader();
        await reader.read();
        writeFileSync(path, "replacement");
        try {
          await reader.read();
        } catch (err) {
          observed = true;
          throw err;
        }
        return Response.json({});
      },
    });
    const result = await runtime.invoke({
      tool: "raw",
      input: { file: uploadFile(path) },
      confirmed: true,
    });
    expect(observed).toBe(true);
    expect(result.ok).toBe(false);
  }));

it("the transport deadline or cancellation stops later file reads even if the fetch adapter ignores abort", () =>
  tempFile(async (path) => {
    for (const abort of [true, false]) {
      const controller = new AbortController();
      let readNext: (() => Promise<unknown>) | undefined;
      const runtime = createRuntime({
        tools: makeTools(),
        timeoutMs: abort ? 1000 : 30,
        fetch: async (_, init) => {
          const reader = (init!.body as ReadableStream<Uint8Array>).getReader();
          readNext = () => reader.read();
          await reader.read();
          if (abort) controller.abort();
          return new Promise<Response>(() => {});
        },
      });
      expect(
        (
          await runtime.invoke({
            tool: "form",
            input: { file: uploadFile(path) },
            confirmed: true,
            signal: controller.signal,
          })
        ).ok,
      ).toBe(false);
      expect(readNext).toBeDefined();
      await expect(readNext!()).rejects.toBeDefined();
    }
  }));

it("missing Base64 reports the public field consistently without exposing the private local file rule", async () => {
  const runtime = createRuntime({ tools: makeTools() });
  for (const tool of ["form", "raw"])
    for (const dryRun of [false, true]) {
      const result = await runtime.invoke({
        tool,
        confirmed: true,
        dryRun,
        input: { file: { filename: "only-a-name" } },
      });
      if (result.ok) throw Error("Missing file data was accepted");
      expect(result.error.details?.param).toBe("file.base64");
      expect(JSON.stringify(result.error.details)).not.toContain("aiKitLocalFile");
    }
});

it("concurrent pulls bound pending file reads, skip cancelled waiters and release permits on failure", async () => {
  const gate = Promise.withResolvers<void>();
  const order: number[] = [];
  let active = 0,
    peak = 0;
  const readers = Array.from({ length: 48 }, (_, i) => {
    const stream = streamBody(
      [
        {
          size: 1,
          check() {},
          async read() {
            order.push(i);
            active++;
            peak = Math.max(active, peak);
            await gate.promise;
            active--;
            if (i % 7 === 0) throw new Error("test read failure");
            return Uint8Array.of(i);
          },
        },
      ],
      {},
    );
    if (!(stream instanceof ReadableStream)) throw Error("Expected stream");
    return stream.getReader();
  });
  const tasks = readers.map((reader) => reader.read());
  const settled = Promise.allSettled(tasks);
  try {
    await readers[27]!.cancel();
    await readers[43]!.cancel();
  } finally {
    gate.resolve();
  }
  const results = await settled;
  expect(peak).toBe(4);
  expect(order).toEqual(readers.map((_, i) => i).filter((i) => i !== 27 && i !== 43));
  expect(active).toBe(0);
  for (const [i, result] of results.entries()) {
    if (i % 7 === 0) expect(result.status).toBe("rejected");
    else if (i === 27 || i === 43)
      expect(result).toMatchObject({ status: "fulfilled", value: { done: true } });
    else expect(result).toMatchObject({ status: "fulfilled", value: { value: Uint8Array.of(i) } });
  }
});

it("concurrent raw and multipart uploads have independent offsets and cancellation on a shared source", () =>
  tempFile(async (path) => {
    const bytes = Buffer.alloc(513 * 1024 + 19);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + (i >>> 16)) % 251;
    writeFileSync(path, bytes);
    const file = uploadFile(path);
    let requests = 0;
    const runtime = createRuntime({
      tools: makeTools(),
      fetch: async (url, init) => {
        const id = requests++;
        const req = new Request(String(url), init);
        if (id % 5 === 0) {
          const reader = req.body!.getReader();
          const first = await reader.read();
          expect(first.done).toBe(false);
          // No downstream consumer may mutate another request's buffer.
          first.value!.fill(0);
          await reader.cancel();
          return new Response(null, { status: 409 });
        }
        const content = String(url).endsWith("/raw")
          ? await req.arrayBuffer()
          : await ((await req.formData()).get("file") as File).arrayBuffer();
        return Response.json({ match: bytes.equals(Buffer.from(content)) });
      },
    });
    const results = await Promise.all(
      Array.from({ length: 32 }, (_, i) =>
        runtime.invoke({ tool: i % 2 ? "raw" : "form", input: { file }, confirmed: true }),
      ),
    );
    expect(requests).toBe(32);
    expect(results.filter((result) => result.ok)).toHaveLength(25);
    for (const result of results) {
      if (result.ok) expect(result.data).toEqual({ match: true });
      else expect(result.error.code).toBe(409);
    }
    expect(await runtime.invoke({ tool: "raw", input: { file }, confirmed: true })).toMatchObject({
      ok: true,
      data: { match: true },
    });
  }));

it("concurrent files with identical names and sizes never share bytes", () =>
  tempFile((left) =>
    tempFile(async (right) => {
      const payloads = [Buffer.alloc(300001, 71), Buffer.alloc(300001, 93)];
      const files = [left, right].map((path, i) => {
        writeFileSync(path, payloads[i]!);
        return uploadFile(path);
      });
      const runtime = createRuntime({
        tools: makeTools(),
        fetch: async (url, init) => {
          const bytes = Buffer.from(await new Request(String(url), init).arrayBuffer());
          return Response.json({ source: payloads.findIndex((data) => bytes.equals(data)) });
        },
      });
      await Promise.all(
        Array.from({ length: 16 }, async (_, i) => {
          const source = i % files.length;
          const result = await runtime.invoke({
            tool: "raw",
            confirmed: true,
            input: { file: files[source]! },
          });
          expect(result).toMatchObject({ ok: true, data: { source } });
        }),
      );
    }),
  ));

it("a transport abort removes a queued read before any file slot becomes free", async () => {
  const gate = Promise.withResolvers<void>();
  const busy = Promise.withResolvers<void>();
  let entered = 0;
  function body(read: () => Promise<Uint8Array>) {
    const stream = streamBody([{ size: 1, check() {}, read }], {});
    if (!(stream instanceof ReadableStream)) throw Error("Expected a stream");
    return stream;
  }
  const pending = Array.from({ length: 4 }, () =>
    body(async () => {
      if (++entered === 4) busy.resolve();
      await gate.promise;
      return Uint8Array.of(0);
    })
      .getReader()
      .read(),
  );
  const abort = new AbortController();
  const pulled = Promise.withResolvers<true>();
  const failed = Promise.withResolvers<true>();
  const client = createHttpClient({
    baseUrl: "https://example.test",
    fetch: async (_, init) => {
      const reader = (init!.body as ReadableStream<Uint8Array>).getReader();
      const read = reader.read();
      pulled.resolve(true);
      try {
        await read;
      } catch {
        failed.resolve(true);
      }
      return Response.json({});
    },
  });
  try {
    await busy.promise;
    const response = client.post(
      "/",
      body(async () => {
        entered++;
        return Uint8Array.of(1);
      }),
      { signal: abort.signal },
    );
    await pulled.promise;
    abort.abort();
    await expect(response).rejects.toMatchObject({ subtype: "cancelled" });
    await failed.promise;
  } finally {
    gate.resolve();
    await Promise.all(pending);
  }
  expect(entered).toBe(4);
});

it("queue pressure does not split a full read into extra file operations", async () => {
  const gate = Promise.withResolvers<void>();
  const chunk = 256 * 1024;
  const buffer = new Uint8Array(chunk);
  const transfers = Array.from({ length: 160 }, async () => {
    const reads: number[][] = [];
    const body = streamBody(
      [
        {
          size: chunk + 13,
          check() {},
          async read(offset, length) {
            reads.push([offset, length]);
            await gate.promise;
            return buffer.subarray(0, length);
          },
        },
      ],
      {},
    );
    if (!(body instanceof ReadableStream)) throw Error("Expected stream");
    const reader = body.getReader();
    while (!(await reader.read()).done) {
      // Drain to EOF without collecting the payload.
    }
    return reads;
  });
  gate.resolve();
  for (const reads of await Promise.all(transfers)) {
    expect(reads).toEqual([
      [0, chunk],
      [chunk, 13],
    ]);
  }
});
