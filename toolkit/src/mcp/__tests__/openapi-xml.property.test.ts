import { it, expect } from "bun:test";
import { createRuntime, fromOpenAPI, createCli, type JsonSchema } from "../../index.js";
import { createHttpMcpHandler } from "../index.js";
import { app, call, list } from "./http-fixture.js";

const baseUrl = "https://xml.example";
const documentUrl = "https://schemas.test/order.json";
const schema = {
  type: "object",
  xml: { name: "order", namespace: "urn:orders", prefix: "o" },
  required: ["id", "name", "labels"],
  additionalProperties: false,
  properties: {
    id: { type: "string", xml: { attribute: true } },
    name: { type: "string", xml: { name: "title", prefix: "o" } },
    labels: {
      type: "array",
      xml: { name: "tags", wrapped: true },
      items: { type: "string", xml: { name: "tag" } },
    },
    numbers: { type: "array", items: { type: "integer", xml: { name: "n" } } },
    active: { type: "boolean" },
    child: { $ref: "#" },
  },
};
const input = {
  labels: ["a", "汉"],
  numbers: [0, 2],
  id: 'a"\t&',
  active: false,
  name: "A < B & C > D\r🙂",
};
const expected =
  '<o:order xmlns:o="urn:orders" id="a&quot;&#x9;&amp;"><o:title>A &lt; B &amp; C &gt; D&#xD;🙂</o:title><tags><tag>a</tag><tag>汉</tag></tags><n>0</n><n>2</n><active>false</active></o:order>';
function spec(content: JsonSchema) {
  return {
    openapi: "3.1.0",
    paths: {
      "/submit": { post: { operationId: "submit", requestBody: { required: true, content } } },
    },
  };
}
function service(content: JsonSchema, xmlRoot?: string) {
  const requests: Request[] = [];
  const tools = fromOpenAPI({
    spec: spec(content),
    baseUrl,
    include: ["submit"],
    resolveDocument: () => schema,
    overrides: { submit: { xmlRoot } },
  });
  const runtime = createRuntime({
    tools,
    fetch: async (url, init) => {
      requests.push(new Request(String(url), init));
      return Response.json({ saved: true });
    },
  });
  return { runtime, requests };
}

it("CLI and MCP serialize typed XML in schema order across referenced schemas, escaped text, attributes and arrays", async () => {
  for (const mime of ["application/xml", "text/xml", "application/vnd.order+xml; charset=utf-8"]) {
    const { runtime, requests } = service({ [mime]: { schema: { $ref: documentUrl } } });
    const mcp = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
    try {
      expect(JSON.stringify((await list(mcp))![0]!.inputSchema)).not.toContain("urn:orders");
      const cli = createCli({ name: "demo", runtime });
      const sink = { write(_s: string) {} };
      expect(
        await cli.execute(["submit", "--yes", "--input", JSON.stringify(input)], {
          stdout: sink,
          stderr: sink,
        }),
      ).toBe(0);
      expect((await call(mcp, "submit", { ...input, _confirm: true })).data).toEqual({
        saved: true,
      });
      expect(requests).toHaveLength(2);
      for (const req of requests) {
        expect(req.headers.get("content-type")).toBe(mime);
        expect(await req.text()).toBe(expected);
      }
    } finally {
      await mcp.close();
    }
  }
});

it("XML multipart parts and standalone XML use the same encoder, including recursive data", async () => {
  const { runtime, requests } = service({
    "multipart/form-data": {
      schema: {
        type: "object",
        properties: { metadata: { $ref: documentUrl }, file: { type: "string", format: "binary" } },
      },
      encoding: { metadata: { contentType: "application/xml" } },
    },
  });
  const child = { id: "2", name: "nested", labels: [] };
  const data = { metadata: { ...input, child }, file: { filename: "demo.txt", base64: "YQ==" } };
  expect(await runtime.invoke({ tool: "submit", input: data, dryRun: true })).toMatchObject({
    ok: true,
    data: { preview: { body: { file: "[REDACTED]", metadata: data.metadata } } },
  });
  expect(requests).toHaveLength(0);
  expect((await runtime.invoke({ tool: "submit", input: data, confirmed: true })).ok).toBe(true);
  const form = await requests[0]!.formData();
  expect(await (form.get("file") as File).text()).toBe("a");
  const xml = form.get("metadata") as File;
  expect(xml.type.split(";")[0]).toBe("application/xml");
  expect(await xml.text()).toBe(
    expected.replace(
      "</o:order>",
      '<o:order id="2"><o:title>nested</o:title><tags/></o:order></o:order>',
    ),
  );
});

it("explicit and component root names are deterministic, invalid XML never reaches transport", async () => {
  const simple = { type: "object", properties: { text: { type: "string" } } };
  const { runtime, requests } = service({ "application/xml": { schema: simple } }, "message");
  for (const text of ["ok", "", "引号 \" '", "1&2", "line\n2"]) {
    expect((await runtime.invoke({ tool: "submit", input: { text }, confirmed: true })).ok).toBe(
      true,
    );
    expect(await requests.pop()!.text()).toBe(
      "<message><text>" + text.replace("&", "&amp;") + "</text></message>",
    );
  }
  for (const text of ["\0", "\u001f", "\ud800", "\uffff"]) {
    for (const dryRun of [true, false]) {
      expect(
        await runtime.invoke({ tool: "submit", input: { text }, dryRun, confirmed: true }),
      ).toMatchObject({ ok: false, error: { subtype: "invalid_argument" } });
    }
  }
  expect(requests).toHaveLength(0);
  for (const xml of [
    { name: "1bad" },
    { name: "bad attr" },
    { name: "root", namespace: "relative" },
    { name: "root", attribute: true },
  ]) {
    expect(() => service({ "application/xml": { schema: { ...simple, xml } } })).toThrow();
  }
  const doc = {
    ...spec({ "application/xml": { schema: { $ref: "#/components/schemas/Message" } } }),
    components: { schemas: { Message: simple } },
  };
  const tools = fromOpenAPI({ spec: doc, baseUrl, include: ["submit"] });
  const other = createRuntime({
    tools,
    fetch: async (_, init) => Response.json({ body: init?.body }),
  });
  expect(
    await other.invoke({ tool: "submit", input: { text: "hello" }, confirmed: true }),
  ).toMatchObject({ ok: true, data: { body: "<Message><text>hello</text></Message>" } });
});

it("binary XML files and schema-less SVG images keep their original bytes", async () => {
  for (const [mime, media] of [
    ["image/svg+xml", {}],
    ["application/xml", { schema: { type: "string", format: "binary" } }],
    ["text/xml", { schema: { type: "string", format: "binary" } }],
  ] as const) {
    const { runtime, requests } = service({ [mime]: media });
    const bytes = Buffer.from('<?xml version="1.0"?><svg/>');
    expect(
      await runtime.invoke({
        tool: "submit",
        input: { file: { filename: "file.xml", base64: bytes.toString("base64") } },
        confirmed: true,
      }),
    ).toMatchObject({ ok: true });
    expect(Buffer.from(await requests.pop()!.arrayBuffer())).toEqual(bytes);
    expect(() => service({ [mime]: media }, "override")).toThrow();
  }
});

it("multipart XML arrays repeat item declarations and retain referenced element names", async () => {
  const ref = { $ref: "#/components/schemas/Entry" };
  const entry = {
    type: "object",
    allOf: [
      { properties: { id: { type: "string", xml: { attribute: true } } } },
      { properties: { id: { minLength: 1 } } },
    ],
  };
  const media = {
    schema: {
      type: "object",
      properties: {
        first: ref,
        docs: {
          type: "array",
          xml: { name: "docs", wrapped: true },
          items: { ...ref, xml: { name: "doc" } },
        },
      },
    },
    encoding: { first: { contentType: "application/xml" }, docs: { contentType: "text/xml" } },
  };
  const doc = {
    ...spec({ "multipart/form-data": media }),
    components: { schemas: { Entry: entry } },
  };
  const tools = fromOpenAPI({ spec: doc, include: ["submit"], baseUrl });
  const requests: Request[] = [];
  const runtime = createRuntime({
    tools,
    fetch: async (url, init) => {
      requests.push(new Request(String(url), init));
      return Response.json({});
    },
  });
  const input = { first: { id: "zero" }, docs: [{ id: "one" }, { id: "two" }] };
  expect(await runtime.invoke({ tool: "submit", input, confirmed: true })).toMatchObject({
    ok: true,
  });
  const form = await requests.pop()!.formData();
  expect(await (form.get("first") as File).text()).toBe('<Entry id="zero"/>');
  expect(await Promise.all(form.getAll("docs").map((x) => (x as File).text()))).toEqual([
    '<doc id="one"/>',
    '<doc id="two"/>',
  ]);
});

it("an attribute cannot rebind a prefix already used on the same element", async () => {
  const xml = { prefix: "p", namespace: "urn:original" };
  const child = {
    type: "object",
    xml,
    properties: {
      id: { type: "string", xml: { attribute: true, prefix: "p", namespace: "urn:conflicting" } },
    },
  };
  const { runtime, requests } = service({
    "application/xml": {
      schema: { type: "object", xml: { ...xml, name: "root" }, properties: { child } },
    },
  });
  for (const dryRun of [true, false])
    expect(
      await runtime.invoke({
        tool: "submit",
        input: { child: { id: "1" } },
        dryRun,
        confirmed: true,
      }),
    ).toMatchObject({ ok: false, error: { subtype: "invalid_argument" } });
  expect(requests).toHaveLength(0);
});
