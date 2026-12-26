import { expect, it } from "bun:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, createCli, fromOpenAPI } from "../../index.js";
import { createHttpMcpHandler } from "../index.js";
import { app, call, list } from "./http-fixture.js";

const binary = { type: "string", format: "binary" };
const ref = { $ref: "#/components/schemas/Binary" };
const upload = { filename: "note.txt", base64: "AP9h", contentType: "text/plain" };
const multipart = {
  schema: {
    type: "object",
    required: ["file"],
    properties: {
      file: ref,
      files: { type: "array", items: ref },
      tags: { type: "array", items: { type: "string" } },
      info: { type: "object" },
      note: { type: "string" },
    },
  },
  encoding: { file: { contentType: "application/pdf" }, info: { contentType: "application/json" } },
};
const spec = {
  openapi: "3.0.3",
  components: { schemas: { Binary: binary } },
  paths: {
    "/upload": {
      post: {
        operationId: "upload",
        requestBody: { required: true, content: { "multipart/form-data": multipart } },
      },
    },
    "/raw/{id}": {
      put: {
        operationId: "raw",
        parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
        requestBody: { content: { "application/octet-stream": { schema: ref } } },
      },
    },
    "/mixed": {
      post: {
        operationId: "mixed",
        parameters: [{ in: "query", name: "mode", schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { type: "object" } },
            "multipart/form-data": multipart,
          },
        },
      },
    },
  },
};
function fixture() {
  const requests: Request[] = [];
  const events: unknown[] = [];
  const tools = fromOpenAPI({
    spec,
    baseUrl: "https://files.test",
    include: ["upload", "raw", "mixed"],
    overrides: {
      upload: {
        policy: {
          mode: "write",
          confirmation: "required",
          dryRun: true,
          sensitiveFields: ["/note"],
        },
      },
      mixed: { contentType: "multipart/form-data" },
    },
  });
  const runtime = createRuntime({
    tools,
    plugins: [
      {
        name: "audit",
        beforeInvoke(e) {
          events.push(e.redactedInput);
        },
        onError(_, e) {
          events.push(e.redactedInput);
        },
      },
    ],
    fetch: async (url, init) => {
      requests.push(new Request(String(url), init));
      return Response.json({ saved: true });
    },
  });
  return { runtime, requests, events };
}
async function verifyForm(req: Request) {
  expect(req.headers.get("content-type")).toStartWith("multipart/form-data; boundary=");
  const form = await req.formData();
  const file = form.get("file") as File;
  expect(file.name).toBe("note.txt");
  expect(file.type).toBe("application/pdf");
  expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([0, 255, 97]);
  expect(form.getAll("files").map((f) => (f as File).name)).toEqual(["note.txt", "note.txt"]);
  expect(form.getAll("tags")).toEqual(["a", "b"]);
  const info = form.get("info") as File;
  expect(info.type.split(";")[0]).toBe("application/json");
  expect(await info.text()).toBe('{"label":"汉"}');
}
it("both MCP modes accept file data, never server paths, and mask all uploads before hooks and preview", async () => {
  const { runtime, requests, events } = fixture();
  for (const mode of ["direct", "meta"] as const) {
    const mcp = createHttpMcpHandler({ ...app, runtime, mode });
    try {
      const input = {
        file: upload,
        files: [upload, upload],
        tags: ["a", "b"],
        info: { label: "汉" },
        note: "private",
      };
      if (mode === "direct") {
        const schema = (await list(mcp))!.find((t) => t.name === "upload")!.inputSchema;
        const validate = new Ajv2020({ strict: false }).compile(schema);
        expect(validate(input)).toBe(true);
        expect(validate({ file: "@path" })).toBe(false);
      }
      const invoke = (data: object, dryRun = false) =>
        mode === "direct"
          ? call(mcp, "upload", { ...data, _confirm: !dryRun, _dryRun: dryRun })
          : call(mcp, "invoke_tool", { name: "upload", input: data, confirmed: !dryRun, dryRun });
      for (const file of [
        "@path",
        { path: "local" },
        { ...upload, filename: "../name" },
        { ...upload, base64: "!!" },
        { ...upload, base64: "A" },
        { ...upload, base64: "AB==" },
      ]) {
        expect((await invoke({ file })).error?.subtype).toBe("invalid_argument");
      }
      expect((await invoke(input, true)).data).toEqual({
        preview: {
          method: "POST",
          path: "/upload",
          body: { ...input, file: "[REDACTED]", files: "[REDACTED]", note: "[REDACTED]" },
        },
      });
      expect(requests).toHaveLength(0);
      expect((await invoke(input)).data).toEqual({ saved: true });
      await verifyForm(requests.pop()!);
      expect(events).toContainEqual({
        ...input,
        file: "[REDACTED]",
        files: "[REDACTED]",
        note: "[REDACTED]",
      });
      expect(JSON.stringify(events)).not.toContain(upload.base64);
    } finally {
      await mcp.close();
    }
  }
});
it("CLI @file flags, including repeated flags, submit the same multipart fields", async () => {
  const { runtime, requests } = fixture();
  const cli = createCli({ name: "demo", runtime });
  const dir = mkdtempSync(join(tmpdir(), "upload with spaces "));
  try {
    const path = join(dir, "note.txt");
    writeFileSync(path, new Uint8Array([0, 255, 97]));
    const stream = { write(_text: string) {} };
    const run = (...flags: string[]) =>
      cli.execute(["upload", ...flags, "--yes", "--json"], { stdout: stream, stderr: stream });
    expect(await run("--file", "@" + dir)).not.toBe(0);
    expect(await run("--input", JSON.stringify({ file: "@" + path }))).not.toBe(0);
    expect(await run("--file", "@" + path, "--tags", "@" + path)).toBe(0);
    expect((await requests.pop()!.formData()).get("tags")).toBe("@" + path);
    expect(
      await run(
        "--file",
        "@" + path,
        "--files",
        "@" + path,
        "--files",
        "@" + path,
        "--tags",
        "a",
        "--tags",
        "b",
        "--info",
        '{"label":"汉"}',
      ),
    ).toBe(0);
    await verifyForm(requests.pop()!);
    expect(requests).toHaveLength(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it("raw bytes and mixed query/body media selection preserve routing, optionality and automatic masking", async () => {
  const { runtime, requests } = fixture();
  for (const [tool, input] of [
    ["raw", { file: upload, id: "1" }],
    ["mixed", { mode: "sync", body: { file: upload } }],
  ] as const) {
    const preview = await runtime.invoke({ tool, input, dryRun: true });
    expect(preview).toMatchObject({
      ok: true,
      data: { preview: { body: tool === "raw" ? "[REDACTED]" : { file: "[REDACTED]" } } },
    });
    expect(requests).toHaveLength(0);
    expect(await runtime.invoke({ tool, input, confirmed: true })).toMatchObject({ ok: true });
    const req = requests.pop()!;
    if (tool === "raw") {
      expect(req.url).toBe("https://files.test/raw/1");
      expect(req.headers.get("content-type")).toBe("application/octet-stream");
      expect([...new Uint8Array(await req.arrayBuffer())]).toEqual([0, 255, 97]);
    } else {
      expect(req.url).toBe("https://files.test/mixed?mode=sync");
      expect((await req.formData()).get("file")).toBeInstanceOf(File);
    }
  }
  expect(await runtime.invoke({ tool: "raw", input: { id: "1" }, confirmed: true })).toMatchObject({
    ok: true,
  });
  expect(requests.pop()!.body).toBeNull();
});

it("3.1 multipart fields accept referenced binary media, including mixed CLI --body file flags", async () => {
  const tools = fromOpenAPI({
    spec: {
      openapi: "3.1.0",
      paths: {
        "/items/{ids}": {
          post: {
            operationId: "send",
            parameters: [
              {
                name: "ids",
                in: "path",
                required: true,
                style: "matrix",
                explode: true,
                schema: { type: "array", items: { type: "integer" } },
              },
            ],
            requestBody: {
              required: true,
              content: {
                "multipart/form-data": {
                  schema: { $ref: "https://files.test/form.json" },
                  encoding: { labels: { style: "form", explode: false } },
                },
              },
            },
          },
        },
      },
    },
    resolveDocument: () => ({
      type: "object",
      required: ["a/b~c"],
      properties: {
        "a/b~c": { contentMediaType: "image/png" },
        labels: { type: "array", items: { type: "string" } },
      },
    }),
    include: ["send"],
    baseUrl: "https://files.test",
    headers: { "Content-Type": "application/json" },
  });
  const requests: Request[] = [];
  const runtime = createRuntime({
    tools,
    fetch: async (url, init) => {
      requests.push(new Request(String(url), init));
      return Response.json({});
    },
  });
  const input = { ids: [1, 2], body: { "a/b~c": upload, labels: ["a", "b"] } };
  expect(await runtime.invoke({ tool: "send", dryRun: true, input })).toMatchObject({
    ok: true,
    data: {
      preview: { path: "/items/;ids=1;ids=2", body: { "a/b~c": "[REDACTED]", labels: ["a", "b"] } },
    },
  });
  const cli = createCli({ name: "demo", runtime });
  const stream = { write(_text: string) {} };
  const args = [
    "send",
    "--yes",
    "--ids",
    "1",
    "--ids",
    "2",
    "--body",
    JSON.stringify({ ...input.body, "a/b~c": "@" + import.meta.path }),
  ];
  expect(await cli.execute(args, { stdout: stream, stderr: stream })).toBe(0);
  const request = requests.pop()!;
  expect(request.url).toBe("https://files.test/items/;ids=1;ids=2");
  const form = await request.formData();
  expect((form.get("a/b~c") as File).type).toBe("image/png");
  expect((form.get("a/b~c") as File).name).toBe("openapi-upload.property.test.ts");
  expect(form.get("labels")).toBe("a,b");
});

it("all padding lengths round-trip as bytes, including empty files, with invalid padding rejected during preview", async () => {
  const { runtime, requests } = fixture();
  for (let n = 0; n < 48; n++) {
    const bytes = Buffer.from(Array.from({ length: n }, (_, i) => (n * 129 + i * 177) % 256));
    const file = { ...upload, base64: bytes.toString("base64") };
    expect(
      await runtime.invoke({ tool: "raw", input: { file, id: "i" }, confirmed: true }),
    ).toMatchObject({ ok: true });
    expect(Buffer.from(await requests.pop()!.arrayBuffer())).toEqual(bytes);
    expect(
      await runtime.invoke({
        tool: "raw",
        input: { file: { ...file, base64: file.base64 + "=" }, id: "i" },
        dryRun: true,
      }),
    ).toMatchObject({ ok: false, error: { subtype: "invalid_argument" } });
    expect(requests).toHaveLength(0);
  }
});

it("external file arrays retain their own bounds and cannot disappear into an empty multipart body", async () => {
  const url = "https://files.test/array.json";
  const schema = {
    type: "object",
    required: ["files"],
    properties: { files: { $ref: url, maxItems: 1 }, attachments: { $ref: url } },
  };
  const tools = fromOpenAPI({
    spec: {
      openapi: "3.1.0",
      paths: {
        "/": {
          post: {
            operationId: "save",
            requestBody: { required: true, content: { "multipart/form-data": { schema } } },
          },
        },
      },
    },
    include: ["save"],
    baseUrl: "https://files.test",
    resolveDocument: () => ({ type: "array", items: binary }),
  });
  const validate = new Ajv2020({ strict: false }).compile(tools[0]!.descriptor.inputSchema);
  const runtime = createRuntime({ tools, fetch: async () => Response.json({}) });
  for (const files of [[], [upload], [upload, upload]]) {
    const input = { files, attachments: [upload, upload] };
    expect(validate(input)).toBe(files.length === 1);
    for (const dryRun of [true, false])
      expect((await runtime.invoke({ tool: "save", input, confirmed: true, dryRun })).ok).toBe(
        files.length === 1,
      );
  }
});

it("3.1 schema-less binary media and per-part content type choices preserve the selected MIME type", async () => {
  const schema = { type: "object", properties: { photo: {} }, required: ["photo"] };
  const post = (operationId: string, type: string, media: object) => ({
    post: { operationId, requestBody: { required: true, content: { [type]: media } } },
  });
  const spec = {
    openapi: "3.1.0",
    paths: {
      "/image": post("image", "image/png", {}),
      "/photo": post("photo", "multipart/form-data", {
        schema,
        encoding: { photo: { contentType: "image/jpeg, image/png" } },
      }),
      "/object": post("object", "application/json; charset=utf-8", { schema: { type: "object" } }),
    },
  };
  const requests: Request[] = [];
  const tools = fromOpenAPI({
    spec,
    include: ["image", "photo", "object"],
    baseUrl: "https://files.test",
  });
  const runtime = createRuntime({
    tools,
    fetch: async (url, init) => {
      requests.push(new Request(String(url), init));
      return Response.json({});
    },
  });
  const photo = { ...upload, contentType: "image/png" };
  for (const [tool, input] of [
    ["image", { file: photo }],
    ["photo", { photo }],
    ["object", { info: "汉" }],
  ] as const)
    expect(await runtime.invoke({ tool, input, confirmed: true })).toMatchObject({ ok: true });
  const image = requests.shift()!;
  expect(image.headers.get("content-type")).toBe("image/png");
  expect([...new Uint8Array(await image.arrayBuffer())]).toEqual([0, 255, 97]);
  expect(((await requests.shift()!.formData()).get("photo") as File).type).toBe("image/png");
  const json = requests.shift()!;
  expect(json.headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(await json.json()).toEqual({ info: "汉" });
  expect(
    await runtime.invoke({ tool: "photo", input: { photo: upload }, confirmed: true }),
  ).toMatchObject({ ok: false, error: { subtype: "invalid_argument" } });
  expect(requests).toHaveLength(0);
});

it("raw files, multipart parts and file arrays never lose unrepresentable rules on conversion", () => {
  for (const rule of [
    { maxLength: 1 },
    { pattern: "abc" },
    { unknownConstraint: true },
    { contentEncoding: "base64" },
    { type: ["string", "null"] },
  ]) {
    for (const file of [
      { ...binary, ...rule },
      { ...ref, ...rule },
      { allOf: [ref], ...rule },
    ]) {
      for (const [type, schema] of [
        ["application/octet-stream", file],
        ["multipart/form-data", { type: "object", properties: { file } }],
        [
          "multipart/form-data",
          { type: "object", properties: { files: { type: "array", items: file } } },
        ],
      ] as const) {
        expect(() =>
          fromOpenAPI({
            include: ["send"],
            baseUrl: "https://test.example",
            spec: {
              openapi: "3.1.0",
              components: spec.components,
              paths: {
                "/send": {
                  post: {
                    operationId: "send",
                    requestBody: { required: true, content: { [type]: { schema } } },
                  },
                },
              },
            },
          }),
        ).toThrow();
      }
    }
  }
});

it("a multipart encoding changes only its own array even when two fields share one schema", async () => {
  const ref = { $ref: "#/components/schemas/Strings" };
  const image = { filename: "x.png", contentType: "image/png", base64: "eA==" };
  for (const reverse of [false, true]) {
    const properties = reverse ? { labels: ref, images: ref } : { images: ref, labels: ref };
    const form = {
      schema: { type: "object", properties, required: ["images", "labels"] },
      encoding: { images: { contentType: "image/png" } },
    };
    const tools = fromOpenAPI({
      spec: {
        openapi: "3.1.0",
        components: {
          schemas: { Strings: { type: "array", items: { type: "string" }, maxItems: 2 } },
        },
        paths: {
          "/": {
            post: {
              operationId: "save",
              requestBody: { required: true, content: { "multipart/form-data": form } },
            },
          },
        },
      },
      baseUrl: "https://files.test",
      include: ["save"],
    });
    let calls = 0;
    const runtime = createRuntime({
      tools,
      fetch: async (url, init) => {
        const form = await new Request(String(url), init).formData();
        expect(form.getAll("labels")).toEqual(["blue", "red"]);
        expect(await (form.get("images") as File).text()).toBe("x");
        calls++;
        return Response.json({});
      },
    });
    for (const images of [[image], ["text"], [image, image, image]])
      for (const labels of [["blue", "red"], [image], ["a", "b", "c"]])
        for (const dryRun of [true, false]) {
          const valid = images.length === 1 && images[0] === image && labels.length === 2;
          const result = await runtime.invoke({
            tool: "save",
            input: { images, labels },
            confirmed: true,
            dryRun,
          });
          expect(result.ok, JSON.stringify(result)).toBe(valid);
        }
    expect(calls).toBe(1);
  }
});
