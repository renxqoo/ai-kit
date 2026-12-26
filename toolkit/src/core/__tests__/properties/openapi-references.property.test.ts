import { it, expect } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRuntime, fromOpenAPI } from "../../index.js";
import { MAX_DEPTH } from "../../tool/json.js";
import { Ajv2020 } from "ajv/dist/2020.js";

const baseUrl = "https://api.example";
const root = {
  openapi: "3.1.0",
  paths: { "/people/{id}": { $ref: "./paths/users.yaml#/person" } },
};

it("each external reference uses its own file as base and only reachable types enter a tool schema", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openapi-refs-"));
  try {
    mkdirSync(join(dir, "paths"));
    mkdirSync(join(dir, "types"));
    const file = (name: string, data: unknown) =>
      writeFileSync(join(dir, name), typeof data === "string" ? data : JSON.stringify(data));
    file("api.json", root);
    file(
      "paths/users.yaml",
      `
person:
  parameters:
    - $ref: ../types/fields.json#/id
  patch:
    operationId: edit
    requestBody:
      $ref: ./write.yaml
`,
    );
    file(
      "paths/write.yaml",
      `required: true
content:
  application/json:
    schema:
      $ref: ../types/user%20record.json#/User
`,
    );
    file("types/fields.json", {
      id: { in: "path", name: "id", required: true, schema: { $ref: "#/Value" } },
      Value: { type: "string", pattern: "^[0-9]+$" },
    });
    file("types/user record.json", {
      User: {
        type: "object",
        required: ["n"],
        properties: {
          n: { $ref: "#/Value" },
          next: { $ref: "./link.yaml#/owner" },
          label: { $ref: "#/a~1b~0c" },
        },
      },
      Value: { type: "integer" },
      "a/b~c": { const: "hello" },
      other: { $ref: "missing.yaml" },
    });
    file("types/link.yaml", "owner:\n  $ref: './user%20record.json#/User'\n");
    for (const source of [join(dir, "api.json"), pathToFileURL(join(dir, "api.json")), root]) {
      const tools = fromOpenAPI({ spec: source, baseUrl, include: ["edit"], baseDir: dir });
      const schema = tools[0]!.descriptor.inputSchema;
      const valid = new Ajv2020({ strict: false }).compile(schema);
      const seen: string[] = [];
      const runtime = createRuntime({
        tools,
        fetch: async (url, init) => {
          seen.push(String(url) + " " + init?.body);
          return Response.json({});
        },
      });
      for (const id of ["001", "bad"])
        for (const n of [2, "2"])
          for (const label of ["hello", "no"]) {
            const body = { n: 1, next: { n }, label },
              input = { id, body };
            const ok = id === "001" && n === 2 && label === "hello";
            expect(valid(input)).toBe(ok);
            expect((await runtime.invoke({ tool: "edit", input, confirmed: true })).ok).toBe(ok);
            expect(seen.splice(0)).toEqual(
              ok ? [baseUrl + "/people/001 " + JSON.stringify(body)] : [],
            );
          }
      for (const hidden of ["user%20record", "missing.yaml", dir, "paths/users"])
        expect(JSON.stringify(schema)).not.toContain(hidden);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("a document loader follows nested URLs once per import, with no implicit remote requests", () => {
  const url = "https://schemas.example/defs/data.json";
  const spec = {
    openapi: "3.1.0",
    paths: {
      "/get": {
        get: {
          operationId: "lookup",
          parameters: [
            { name: "n", in: "query", schema: { $ref: url + "#/value" } },
            { name: "i", in: "query", schema: { $ref: url + "#/index" } },
          ],
        },
      },
    },
  };
  expect(() => fromOpenAPI({ spec, include: ["lookup"], baseUrl })).toThrow();
  const seen: string[] = [];
  const tools = fromOpenAPI({
    spec,
    include: ["lookup"],
    baseUrl,
    resolveDocument(location) {
      seen.push(location.href);
      return location.href === url
        ? { value: { $ref: "../number.json" }, index: { $ref: "../number.json" } }
        : { type: "integer" };
    },
  });
  expect(seen).toEqual([url, "https://schemas.example/number.json"]);
  const check = new Ajv2020({ strict: false }).compile(tools[0]!.descriptor.inputSchema);
  expect(check({ n: 1, i: 2 })).toBe(true);
  expect(check({ n: "1", i: 2 })).toBe(false);
});

it("missing pointers, reference-only cycles and relative files without a base fail at import", () => {
  for (const ref of ["#/missing", "one.json", "https://schema.example/one.json"]) {
    const spec = {
      openapi: "3.1.0",
      paths: {
        "/get": {
          get: {
            operationId: "get",
            parameters: [{ name: "id", in: "query", schema: { $ref: ref } }],
          },
        },
      },
    };
    expect(() =>
      fromOpenAPI({
        spec,
        baseUrl,
        include: ["get"],
        resolveDocument: () => ({ $ref: "one.json" }),
      }),
    ).toThrow();
  }
});

it("sibling constraints in external alias chains survive and form rules stay local to the form", async () => {
  const url = "https://schemas.test/input.json";
  const common = { $ref: url + "#/Data" };
  const data = {
    Data: { type: "object", properties: { names: { type: "array", items: { type: "string" } } } },
    Required: { ...common, required: ["names"] },
  };
  const post = (
    operationId: string,
    contentType: string,
    schema: object,
    parameters: object[] = [],
  ) => ({
    post: {
      operationId,
      parameters,
      requestBody: { required: true, content: { [contentType]: { schema } } },
    },
  });
  const spec = {
    openapi: "3.1.0",
    paths: {
      "/save": post("save", "application/json", { $ref: url + "#/Required" }),
      "/form": post("form", "application/x-www-form-urlencoded", { allOf: [common] }, [
        { in: "query", name: "json", content: { "application/json": { schema: common } } },
      ]),
    },
  };
  const tools = fromOpenAPI({
    spec,
    include: ["save", "form"],
    baseUrl,
    resolveDocument: () => data,
  });
  const runtime = createRuntime({ tools, fetch: async () => Response.json({}) });
  for (const [tool, input, ok] of [
    ["save", {}, false],
    ["save", { names: [] }, true],
    ["form", { json: { names: [] }, body: { names: ["a"] } }, true],
    ["form", { json: { names: ["a"] }, body: { names: [] } }, false],
  ] as const) {
    const schema = tools.find((t) => t.descriptor.name === tool)!.descriptor.inputSchema;
    expect(new Ajv2020({ strict: false }).compile(schema)(input)).toBe(ok);
    expect((await runtime.invoke({ tool, input, confirmed: true })).ok).toBe(ok);
  }
});

it("remote roots and relative resources require the explicit synchronous loader", () => {
  const spec = new URL("https://schemas.test/project/api.yaml");
  const seen: string[] = [];
  const source = { spec, baseUrl, include: ["get"] };
  const api = {
    openapi: "3.1.0",
    paths: {
      "/": {
        get: {
          operationId: "get",
          parameters: [{ in: "query", name: "id", schema: { $ref: "../data.json#/id" } }],
        },
      },
    },
  };
  expect(() => fromOpenAPI(source)).toThrow();
  const tools = fromOpenAPI({
    ...source,
    resolveDocument(url) {
      seen.push(url.href);
      return url.href === spec.href ? api : { id: { type: "string", pattern: "^a" } };
    },
  });
  expect(seen).toEqual([spec.href, "https://schemas.test/data.json"]);
  expect(
    new Ajv2020({ strict: false }).compile(tools[0]!.descriptor.inputSchema)({ id: "bad" }),
  ).toBe(false);
  expect(() => fromOpenAPI({ ...source, resolveDocument: () => Promise.resolve(api) })).toThrow();
});

it("sharing a required definition cannot transfer a read-only exemption to a writable sibling", async () => {
  const shared = { $ref: "#/components/schemas/Common" };
  const managed = { allOf: [shared, { properties: { stamp: { readOnly: true } } }] };
  for (const reverse of [true, false]) {
    const properties = reverse ? { managed, editable: shared } : { editable: shared, managed };
    const schema = { type: "object", properties, required: ["editable", "managed"] };
    const tools = fromOpenAPI({
      spec: {
        openapi: "3.1.0",
        components: {
          schemas: {
            Common: {
              type: "object",
              required: ["stamp"],
              properties: { stamp: { type: "string" } },
            },
          },
        },
        paths: {
          "/save": {
            post: {
              operationId: "save",
              requestBody: { required: true, content: { "application/json": { schema } } },
            },
          },
        },
      },
      baseUrl,
      include: ["save"],
    });
    const valid = new Ajv2020({ strict: false }).compile(tools[0]!.descriptor.inputSchema);
    const runtime = createRuntime({ tools });
    for (const managed of [{}, { stamp: "owned" }])
      for (const editable of [{}, { stamp: "mine" }]) {
        const input = { managed, editable };
        const ok = !Object.hasOwn(managed, "stamp") && Object.hasOwn(editable, "stamp");
        expect(valid(input)).toBe(ok);
        expect((await runtime.invoke({ tool: "save", input, dryRun: true })).ok).toBe(ok);
      }
  }
});

it("read-only discovery stops loading deeper documents at the schema depth limit", () => {
  const reference = (i: number) => ({ $ref: "https://schemas.example/" + i });
  for (const wrap of [false, true]) {
    let loads = 0;
    const get = {
      operationId: "lookup",
      parameters: [{ name: "id", in: "query", schema: reference(0) }],
    };
    expect(() =>
      fromOpenAPI({
        spec: { openapi: "3.1.0", paths: { "/get": { get } } },
        include: ["lookup"],
        baseUrl,
        resolveDocument() {
          // Bound the counterexample even if the importer stops enforcing depth.
          if (++loads > MAX_DEPTH) throw new Error("loader called past the limit");
          return wrap ? { allOf: [reference(loads)] } : reference(loads);
        },
      }),
    ).toThrow(/depth/);
    expect(loads).toBeLessThanOrEqual(MAX_DEPTH);
  }
});

it("nested intersections share server-owned fields by input location, including array items", async () => {
  const required = {
    type: "object",
    properties: { id: { type: "integer" }, name: { type: "string" } },
    required: ["id", "name"],
  };
  const owned = { type: "object", properties: { id: { type: "integer", readOnly: true } } };
  const ref = { $ref: "#/components/schemas/Shared" };
  for (const array of [false, true])
    for (const reverse of [false, true]) {
      const shape = (value: object) => (array ? { type: "array", items: value } : value);
      const branches = [
        { properties: { profile: shape(ref) } },
        { properties: { profile: shape(owned) } },
      ];
      const schema = {
        type: "object",
        properties: { editable: shape(ref) },
        required: ["profile", "editable"],
        allOf: reverse ? branches.reverse() : branches,
      };
      const tools = fromOpenAPI({
        spec: {
          openapi: "3.1.0",
          components: { schemas: { Shared: required } },
          paths: {
            "/save": {
              post: {
                operationId: "save",
                requestBody: { required: true, content: { "application/json": { schema } } },
              },
            },
          },
        },
        baseUrl,
        include: ["save"],
      });
      const sent: unknown[] = [];
      const runtime = createRuntime({
        tools,
        fetch: async (_, init) => {
          sent.push(JSON.parse(String(init?.body)));
          return Response.json({});
        },
      });
      const row = (value: object) => (array ? [value] : value);
      for (const profile of [{ name: "a" }, { name: "a", id: 1 }, {}])
        for (const editable of [{ name: "b", id: 2 }, { name: "b" }]) {
          const input = { profile: row(profile), editable: row(editable) };
          const valid = "name" in profile && !("id" in profile) && "id" in editable;
          for (const dryRun of [true, false]) {
            expect(
              (await runtime.invoke({ tool: "save", input, dryRun, confirmed: true })).ok,
              JSON.stringify(input),
            ).toBe(valid);
            expect(sent.splice(0)).toEqual(valid && !dryRun ? [input] : []);
          }
        }
    }
});

it("unconditional ownership removes server fields from branch and dependency requirements only", async () => {
  const properties = {
    id: { type: "integer", readOnly: true },
    name: { type: "string" },
    type: { type: "string" },
  };
  for (const constraint of [
    { anyOf: [{ required: ["id", "name"] }] },
    { oneOf: [{ required: ["id", "name"] }] },
    { dependentRequired: { type: ["id", "name"] } },
    { dependentSchemas: { type: { required: ["id", "name"] } } },
    { if: { required: ["type"] }, then: { required: ["id", "name"] } },
  ]) {
    const schema = { type: "object", properties, required: ["type"], ...constraint };
    const tools = fromOpenAPI({
      spec: {
        openapi: "3.1.0",
        paths: {
          "/save": {
            post: {
              operationId: "save",
              requestBody: { required: true, content: { "application/json": { schema } } },
            },
          },
        },
      },
      baseUrl,
      include: ["save"],
    });
    const rt = createRuntime({ tools });
    for (const input of [
      { type: "a", name: "n" },
      { type: "a", name: "n", id: 1 },
      { type: "a" },
    ]) {
      expect(
        (await rt.invoke({ tool: "save", input, dryRun: true })).ok,
        JSON.stringify(constraint),
      ).toBe("name" in input && !("id" in input));
    }
  }
});
