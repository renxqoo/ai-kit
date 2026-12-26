import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import {
  createCli,
  createRuntime,
  defineTool,
  defineTask,
  defineService,
  defineHttpService,
  fromOpenAPI,
  uploadFile,
} from "@myriosx/toolkit";
import * as core from "@myriosx/toolkit/core";
import * as cli from "@myriosx/toolkit/cli";
import * as mcp from "@myriosx/toolkit/mcp";
import { createOAuth21Manager, startLoopbackCallbackServer } from "@myriosx/toolkit/core/auth";
import { withSqliteLock, createKeychainStore } from "@myriosx/toolkit/core/store-local";
import { z } from "zod";

assert.equal(defineTool, core.defineTool);
assert.equal(defineTool, cli.defineTool);
assert.equal(createRuntime, core.createRuntime);
assert.equal(createCli, cli.createCli);

assert.equal(defineHttpService, cli.defineHttpService);
assert.equal(fromOpenAPI, core.fromOpenAPI);
assert.equal(uploadFile, cli.uploadFile);

const http = core.createHttpClient({ fetch: async () => new Response('{"id":1}\n') });
const feed = await http.stream({
  method: "GET",
  path: "https://company.example/feed",
  maxEvents: 1,
});
const ids: number[] = [];
for await (const item of feed.ndjson<{ id: number }>()) if (item.data) ids.push(item.data.id);
assert.deepEqual(ids, [1]);
assert.equal(core.parseRetryAfterMs("2"), 2000);
assert.equal(typeof core.probeWebSocket, "function");

const baseUrl = "https://company.example";
const api = createRuntime({
  tools: [
    ...defineHttpService({
      name: "users",
      baseUrl,
      operations: {
        get: { method: "GET", path: "/users/{id}", input: z.object({ id: z.string() }) },
      },
    }),
    ...fromOpenAPI({
      baseUrl,
      spec: { openapi: "3.1.0", paths: { "/status": { get: { operationId: "status" } } } },
      include: ["status"],
    }),
  ],
  fetch: async (url) => Response.json({ url: String(url) }),
});
for (const [tool, path] of [
  ["users.get", "/users/01"],
  ["status", "/status"],
] as const) {
  const result = await api.invoke({ tool, input: tool === "status" ? {} : { id: "01" } });
  assert.ok(result.ok);
  assert.deepEqual(result.data, { url: baseUrl + path });
}

// Exercise the actual packed declarations, resolver and multipart encoder on both runtimes.
const blobUrl = "https://schemas.example/file.json";
const bytes = Buffer.alloc(4 * 1024 * 1024, 0xf3);
const files = createRuntime({
  tools: fromOpenAPI({
    baseUrl,
    spec: {
      openapi: "3.1.0",
      paths: {
        "/upload": {
          post: {
            operationId: "upload",
            requestBody: {
              required: true,
              content: {
                "multipart/form-data": {
                  schema: {
                    type: "object",
                    properties: { file: { $ref: blobUrl } },
                    required: ["file"],
                  },
                },
              },
            },
          },
        },
      },
    },
    include: ["upload"],
    overrides: { upload: { contentType: "multipart/form-data" } },
    resolveDocument(url) {
      assert.equal(url.href, blobUrl);
      return { type: "string", format: "binary" };
    },
  }),
  fetch: async (url, init) => {
    const form = await new Request(String(url), init).formData();
    const file = form.get("file");
    assert.ok(file && typeof file !== "string");
    assert.equal(file.name, "sample.bin");
    assert.ok(Buffer.from(await file.arrayBuffer()).equals(bytes));
    return Response.json({ saved: true });
  },
});
const sent = await files.invoke({
  tool: "upload",
  confirmed: true,
  input: { file: { filename: "sample.bin", base64: bytes.toString("base64") } },
});
assert.ok(sent.ok);
assert.deepEqual(sent.data, { saved: true });

writeFileSync("sample.bin", bytes);
const streamed = await files.invoke({
  tool: "upload",
  confirmed: true,
  input: { file: uploadFile("sample.bin") },
});
assert.ok(streamed.ok);
assert.deepEqual(streamed.data, { saved: true });

const xml = createRuntime({
  tools: fromOpenAPI({
    spec: {
      openapi: "3.1.0",
      paths: {
        "/write": {
          post: {
            operationId: "write",
            requestBody: {
              required: true,
              content: {
                "application/xml": {
                  schema: { type: "object", properties: { value: { type: "string" } } },
                },
              },
            },
          },
        },
      },
    },
    baseUrl,
    include: ["write"],
    overrides: { write: { xmlRoot: "Entry" } },
  }),
  fetch: async (_, init) => Response.json({ sent: init?.body }),
});
const written = await xml.invoke({ tool: "write", input: { value: "a&b" }, confirmed: true });
assert.ok(written.ok);
assert.deepEqual(written.data, { sent: "<Entry><value>a&amp;b</value></Entry>" });

for (const entry of process.argv.slice(2)) await import(entry);

if (!process.versions.bun) {
  assert.throws(() => startLoopbackCallbackServer({ expectedState: "test" }), {
    subtype: "bun_required",
  });
  await assert.rejects(createKeychainStore({ dir: "./state" }).get("demo"), {
    subtype: "keychain_unavailable",
  });
  assert.equal(await withSqliteLock("./locks", "test", () => 42), 42);
}

const oauth = createOAuth21Manager({
  namespace: "npm",
  store: core.createMemoryStore(),
  clientId: "demo",
  endpoints: {
    authorizationEndpoint: "https://login.example/authorize",
    tokenEndpoint: "https://login.example/token",
  },
  fetch: async (_url, init) => {
    const form = new URLSearchParams(String(init?.body));
    assert.equal(form.get("code"), "authorized");
    assert.ok(form.get("code_verifier"));
    return Response.json({ access_token: "example-token", token_type: "Bearer" });
  },
});
let callbackStatus = 0;
const login = await oauth.login({
  signal: AbortSignal.timeout(5000),
  async openBrowser(url) {
    const params = new URL(url).searchParams;
    assert.equal(params.get("code_challenge_method"), "S256");
    const callback = new URL(params.get("redirect_uri")!);
    assert.equal(callback.hostname, "127.0.0.1");
    callback.searchParams.set("code", "authorized");
    callback.searchParams.set("state", "unrelated");
    assert.equal((await fetch(callback)).status, 400);
    callback.searchParams.set("state", params.get("state")!);
    callbackStatus = (await fetch(callback)).status;
  },
});
assert.equal(callbackStatus, 200);
assert.equal(login.status, "authenticated");
assert.equal((await oauth.resolver.resolve())?.token, "example-token");

const receiptOptions = {
  store: core.createMemoryStore(),
  scope: ["demo"],
  key: "k",
  fingerprint: "one",
};
for (const replayed of [false, true]) {
  const result = await core.runIdempotent(receiptOptions, () => ({ created: new Date(0) }));
  const created: string = result.data.created;
  assert.equal(created, "1970-01-01T00:00:00.000Z");
  assert.equal(result.replayed, replayed);
}

const tool = defineTool({
  name: "hello.greet",
  input: z.object({ name: z.string() }),
  run: (_, input) => {
    // @ts-expect-error A missing type declaration would silently turn this into any.
    const _invalid: number = input.name;
    return { data: { greeting: input.name.toUpperCase() } };
  },
});
const tasks = defineTask({
  name: "jobs",
  input: z.object({ title: z.string() }),
  start: (_, input) => {
    // @ts-expect-error The input must stay typed across the published declarations.
    const _wrong: number = input.title;
    return { state: "queued", id: input.title };
  },
  status: (_, id) => ({ state: "succeeded", id, data: { id } }),
});
const service = defineService({
  namespace: "library",
  operations: [
    {
      name: "find",
      method: "FindByKey",
      policy: { mode: "read" },
      inputSchema: { type: "object", properties: { ids: { type: "array", uniqueItems: true } } },
    },
  ],
  executionLimit(operation, input) {
    const method: "FindByKey" = operation.method;
    assert.equal(method, "FindByKey");
    return { timeoutMs: Number(input.timeoutMs ?? 1000) };
  },
  invoke(operation, input) {
    const method: "FindByKey" = operation.method;
    // @ts-expect-error Unknown JSON values must be narrowed before use.
    const _invalid: string = input.key;
    return { data: { method, key: input.key } };
  },
});
const app = createCli({
  name: "demo",
  runtime: createRuntime({ tools: [tool, ...tasks, ...service] }),
});
const invalid = await app.runtime.invoke({ tool: "library.find", input: { ids: [1, 1] } });
assert.ok(!invalid.ok && invalid.error.subtype === "invalid_argument");
assert.equal(core.createRuntimeMetrics().snapshot().invocations, 0);
const found = await app.runtime.invoke({ tool: "library.find", input: { key: 42 } });
assert.ok(found.ok);
assert.deepEqual(found.data, { method: "FindByKey", key: 42 });
const done = await app.runtime.invoke({ tool: "jobs.wait", input: { id: "123" } });
assert.ok(done.ok);
assert.deepEqual(done.data, { id: "123" });
await mcp.createMcpServer(app, "mcp-stdio").close();
const endpoint = { command: process.execPath, args: ["sdk/cli.mjs", "mcp"] };
const client = await mcp.createMcpClient(endpoint);
try {
  assert.equal((await client.listTools())[0]?.name, "text_hex");
  const result = await client.callTool("text_hex", { text: "Hello" });
  assert.deepEqual(result.structuredContent?.data, { value: "48656c6c6f" });
  const imported = await mcp.fromMCP({
    name: "local",
    client,
    include: ["text_hex"],
    readOnly: ["text_hex"],
  });
  try {
    const forwarded = await createRuntime({ tools: imported }).invoke({
      tool: "local.text-hex",
      input: { text: "B" },
    });
    assert.ok(forwarded.ok);
    assert.equal((forwarded.data as { data: { value: string } }).data.value, "42");
  } finally {
    await imported.close();
  }
} finally {
  await client.close();
}
// The same packed HTTP client must reuse a bounded socket pool on Node and Bun.
const handler = mcp.createHttpMcpHandler(app);
const ports = new Set<number>();
const server = createServer(async (req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  ports.add(req.socket.remotePort!);
  const response = await handler.fetch(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { accept: req.headers.accept!, "content-type": req.headers["content-type"]! },
      body: await text(req),
    }),
  );
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(await response.text());
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
try {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const httpClient = await mcp.createMcpClient({
    url: "http://127.0.0.1:" + address.port + "/mcp",
    maxConcurrentRequests: 2,
  });
  try {
    assert.ok((await httpClient.listTools()).some(({ name }) => name === "library_find"));
    for (let i = 0; i < 5; i++) {
      const results = await Promise.all(
        [i, i + 1].map((key) => httpClient.callTool("library_find", { key })),
      );
      assert.deepEqual(results[0]?.structuredContent?.data, { method: "FindByKey", key: i });
    }
    assert.ok(ports.size > 0 && ports.size <= 2, "HTTP sockets used: " + ports.size);
  } finally {
    await httpClient.close();
  }
} finally {
  server.close();
  await handler.close();
}
await app.run(["hello", "greet", "--name", "Ada", "--json"]);
