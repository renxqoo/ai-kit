import { it, expect } from "bun:test";
import { createRuntime, fromOpenAPI, type JsonSchema } from "../../index.js";

const baseUrl = "https://example.test/v2";
const scalar = { type: "string" };
const list = { type: "array", items: scalar };
const object = { type: "object", properties: { x: scalar, y: scalar } };
const requestBody = (type: string, schema: JsonSchema, encoding?: JsonSchema) => ({
  required: true,
  content: { [type]: { schema, encoding } },
});

function api(method: string, path: string, op: JsonSchema) {
  const spec = {
    openapi: "3.1.0",
    paths: { [path]: { [method]: { operationId: "test", ...op } } },
  };
  const requests: Request[] = [];
  const runtime = createRuntime({
    tools: fromOpenAPI({ spec, baseUrl, include: ["test"] }),
    fetch: async (url, init) => {
      requests.push(new Request(String(url), init));
      return Response.json({});
    },
  });
  return {
    requests,
    async invoke(input: JsonSchema) {
      const result = await runtime.invoke({ tool: "test", input, confirmed: true });
      expect(result).toMatchObject({ ok: true });
      return requests.pop()!;
    },
    runtime,
  };
}

it("path styles encode scalar values separately from delimiters and preserve segment validation", async () => {
  for (const [style, explode, values, fields] of [
    ["simple", false, "a%2Cb,c", "x,a%2Cb,y,c"],
    ["simple", true, "a%2Cb,c", "x=a%2Cb,y=c"],
    ["label", false, ".a%2Cb,c", ".x,a%2Cb,y,c"],
    ["label", true, ".a%2Cb.c", ".x=a%2Cb.y=c"],
    ["matrix", false, ";q=a%2Cb,c", ";q=x,a%2Cb,y,c"],
    ["matrix", true, ";q=a%2Cb;q=c", ";x=a%2Cb;y=c"],
  ] as const)
    for (const [schema, value, expected] of [
      [list, ["a,b", "c"], values],
      [object, { x: "a,b", y: "c" }, fields],
    ] as const) {
      const { invoke, runtime, requests } = api("get", "/things/{q}", {
        parameters: [{ in: "path", name: "q", style, explode, schema, required: true }],
      });
      expect((await invoke({ q: value })).url).toBe(baseUrl + "/things/" + expected);
      for (const bad of ["../item", "..", "a/b"]) {
        const result = await runtime.invoke({
          tool: "test",
          input: { q: schema === list ? [bad] : { x: bad } },
        });
        expect(result).toMatchObject({ ok: false, error: { subtype: "invalid_path_param" } });
        expect(requests).toHaveLength(0);
      }
    }
});

it("form, delimited and deep query styles preserve values and do not introduce stray parameters", async () => {
  for (const [style, explode, expected] of [
    ["form", true, "q=a%2Cb&q=c%2Bd"],
    ["form", false, "q=a%2Cb,c%2Bd"],
    ["spaceDelimited", false, "q=a%2Cb%20c%2Bd"],
    ["pipeDelimited", false, "q=a%2Cb%7Cc%2Bd"],
  ] as const) {
    const { invoke } = api("get", "/search", {
      parameters: [{ name: "q", in: "query", schema: list, style, explode }],
    });
    expect((await invoke({ q: ["a,b", "c+d"] })).url).toBe(baseUrl + "/search?" + expected);
  }
  const { invoke } = api("get", "/search", {
    parameters: [
      { name: "filter", in: "query", style: "deepObject", explode: true, schema: object },
      { name: "extra", in: "query", schema: object, style: "form", explode: true },
      { name: "packed", in: "query", schema: object, style: "form", explode: false },
      { name: "target", in: "query", schema: scalar, allowReserved: true },
      {
        name: "json",
        in: "query",
        content: { "application/json": { schema: { type: "object" } } },
      },
    ],
  });
  const req = await invoke({
    filter: { x: "汉 &+" },
    extra: { y: "tag" },
    packed: { x: "a,b", y: "z" },
    target: "a/b?x=1&flag+#",
    json: { a: { b: true } },
  });
  const url = new URL(req.url);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    "filter[x]": "汉 &+",
    y: "tag",
    packed: "x,a,b,y,z",
    target: "a/b?x=1&flag+#",
    json: '{"a":{"b":true}}',
  });
  expect(url.search).toContain("target=a/b?");
  expect(url.search).toContain("packed=x,a%2Cb,y,z");
});

it("form-urlencoded request bodies share query style rules and respect path, query and nested body locations", async () => {
  const body = requestBody(
    "application/x-www-form-urlencoded",
    {
      type: "object",
      properties: { text: scalar, tag: list, pair: object, packed: list },
    },
    { pair: { style: "deepObject", explode: true }, packed: { style: "form", explode: false } },
  );
  const { invoke } = api("post", "/submit/{key}", {
    parameters: [
      { in: "path", name: "key", required: true, schema: scalar },
      { in: "query", name: "mode", schema: scalar },
    ],
    requestBody: body,
  });
  const req = await invoke({
    key: "a",
    mode: "fast",
    body: { text: "hello +", tag: ["x", "y"], pair: { x: "a=b" }, packed: ["1", "2"] },
  });
  expect(req.url).toBe(baseUrl + "/submit/a?mode=fast");
  expect(req.headers.get("content-type")).toStartWith("application/x-www-form-urlencoded");
  expect([...new URLSearchParams(await req.text())]).toEqual([
    ["text", "hello +"],
    ["tag", "x"],
    ["tag", "y"],
    ["pair[x]", "a=b"],
    ["packed", "1,2"],
  ]);
});

it("unsupported style combinations and duplicate query keys are rejected instead of overwriting a value", async () => {
  for (const field of [
    { style: "deepObject", explode: false, schema: object },
    { style: "pipeDelimited", explode: true, schema: list },
    { style: "unknown", schema: scalar },
    { style: "deepObject", explode: true, schema: { type: "object", properties: { x: object } } },
  ])
    expect(() =>
      api("get", "/search", { parameters: [{ name: "q", in: "query", ...field }] }),
    ).toThrow();
  const { runtime, requests } = api("get", "/search", {
    parameters: [
      { name: "q", in: "query", schema: object, explode: true },
      { name: "x", in: "query", schema: scalar },
    ],
  });
  expect(
    await runtime.invoke({ tool: "test", input: { x: "first", q: { x: "other" } } }),
  ).toMatchObject({ ok: false, error: { subtype: "invalid_argument" } });
  expect(requests).toHaveLength(0);
});

it("JSON content parameters preserve explicit null, and literal text is never JSON-quoted", async () => {
  for (const type of ["application/json", "application/vnd.api+json"]) {
    const { invoke } = api("post", "/run", {
      parameters: [
        {
          name: "filter",
          in: "query",
          required: true,
          content: { [type]: { schema: { type: ["object", "null"] } } },
        },
      ],
      requestBody: requestBody(type, { type: "object" }),
    });
    for (const filter of [null, { q: "hello + & ?", ids: [1, 2] }]) {
      const request = await invoke({ filter, body: { ok: true } });
      expect(new URL(request.url).searchParams.get("filter")).toEqual(JSON.stringify(filter));
      expect(request.headers.get("content-type")).toBe(type);
      expect(await request.json()).toEqual({ ok: true });
    }
  }
  const { invoke } = api("put", "/run", { requestBody: requestBody("text/plain", scalar) });
  const request = await invoke({ body: "123\n汉" });
  expect(request.headers.get("content-type")).toStartWith("text/plain");
  expect(await request.text()).toBe("123\n汉");
});

it("invalid form declarations and ambiguous media selections fail at registration", () => {
  for (const body of [
    { content: { "text/plain": { schema: scalar }, "application/octet-stream": {} } },
    requestBody("multipart/form-data", object, { y: { headers: {} } }),
    requestBody(
      "multipart/form-data",
      { type: "object", properties: { item: object } },
      { item: { contentType: "application/xml" } },
    ),
    requestBody("multipart/form-data", object, { z: { contentType: "text/plain" } }),
    requestBody("application/x-www-form-urlencoded", object, { y: { style: "deepObject" } }),
    requestBody("application/x-www-form-urlencoded", {
      properties: { file: { ...scalar, format: "binary" } },
    }),
  ])
    expect(() => api("post", "/form", { requestBody: body })).toThrow();
});

it("form-encoded JSON fields and literal separators survive special characters in the input", async () => {
  const { invoke } = api("post", "/form", {
    requestBody: requestBody(
      "application/x-www-form-urlencoded",
      { type: "object", properties: { value: scalar, info: { type: "object" }, tags: list } },
      { info: { contentType: "application/json" }, tags: { explode: false, allowReserved: true } },
    ),
  });
  for (const value of ["", "x,y", "a&b=3", "x + y", "a/b", "汉🙂", "%2F", "[]#?"]) {
    const info = { nested: [value] };
    const raw = await (await invoke({ value, info, tags: [value, "b"] })).text();
    const form = new URLSearchParams(raw);
    expect([...form]).toEqual([
      ["value", value],
      ["info", JSON.stringify(info)],
      ["tags", value + ",b"],
    ]);
    expect(raw.split("tags=")[1]?.split(",")).toHaveLength(2);
  }
});

it("previews and commits both reject ambiguous query values before transport", async () => {
  for (const [parameters, input] of [
    [
      [
        { name: "q", in: "query", schema: object },
        { name: "x", in: "query", schema: scalar },
      ],
      { q: { x: "a" }, x: "b" },
    ],
    [[{ name: "q", in: "query", schema: list, style: "pipeDelimited" }], { q: ["a|b", "c"] }],
  ] as const) {
    const { runtime, requests } = api("post", "/submit", { parameters });
    for (const dryRun of [true, false])
      expect(await runtime.invoke({ tool: "test", input, dryRun, confirmed: true })).toMatchObject({
        ok: false,
        error: { subtype: "invalid_argument" },
      });
    expect(requests).toHaveLength(0);
  }
  const { invoke } = api("get", "/items/{q}", {
    parameters: [
      { name: "q", in: "path", schema: list, style: "label", explode: true, required: true },
    ],
  });
  expect((await invoke({ q: ["a.b", "c"] })).url).toBe(baseUrl + "/items/.a%2Eb.c");
});

it("header parameters require opt-in and stay separate from the query and request body", async () => {
  const options = (name: string) => ({
    baseUrl,
    include: ["save"],
    spec: {
      openapi: "3.1.0",
      paths: {
        "/items": {
          post: {
            operationId: "save",
            parameters: [
              { name, in: "header", required: true, schema: list },
              { name: "tag", in: "query", schema: scalar },
            ],
            requestBody: requestBody("application/json", object),
          },
        },
      },
    },
  });
  expect(() => fromOpenAPI(options("X-Tags"))).toThrow();
  for (const name of ["Authorization", "x-Trace-Id", "Host", "Content-Length", "X-Bad\nName"]) {
    expect(() => fromOpenAPI({ ...options(name), allowHeaderParams: true })).toThrow();
  }
  const requests: Request[] = [];
  const runtime = createRuntime({
    tools: fromOpenAPI({ ...options("X-Tags"), allowHeaderParams: true }),
    fetch: async (url, init) => {
      requests.push(new Request(String(url), init));
      return Response.json({});
    },
  });
  const input = { "X-Tags": ["north", "blue"], tag: "v2", body: { x: "data" } };
  const preview = await runtime.invoke({ tool: "save", input, dryRun: true });
  expect(preview).toMatchObject({
    ok: true,
    data: {
      preview: { headers: { "X-Tags": "north,blue" }, query: { tag: "v2" }, body: { x: "data" } },
    },
  });
  const invalid = await runtime.invoke({
    tool: "save",
    input: { ...input, "X-Tags": ["bad\nvalue"] },
    confirmed: true,
  });
  expect(invalid.ok).toBe(false);
  expect(requests).toHaveLength(0);
  expect((await runtime.invoke({ tool: "save", input, confirmed: true })).ok).toBe(true);
  expect(requests[0]?.url).toBe(baseUrl + "/items?tag=v2");
  expect(requests[0]?.headers.get("x-tags")).toBe("north,blue");
  expect(await requests[0]?.json()).toEqual({ x: "data" });
});
