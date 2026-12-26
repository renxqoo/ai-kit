import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCli, createRuntime, fromOpenAPI, type JsonSchema } from "../../index.js";
import { createHttpMcpHandler } from "../index.js";
import { app, call, list } from "./http-fixture.js";

const baseUrl = "https://api.example/v2";
const id = { name: "id", in: "path", required: true, schema: { type: "string" } };
const get = {
  operationId: "getUser",
  summary: "Find one user",
  parameters: [{ name: "tag", in: "query", schema: { type: "array", items: { type: "string" } } }],
};
const write = {
  operationId: "createUser",
  requestBody: { $ref: "#/components/requestBodies/Create" },
};
const spec = {
  openapi: "3.0.3",
  servers: [{ url: baseUrl }],
  paths: {
    "/users/{id}": {
      parameters: [
        { $ref: "#/components/parameters/UserId" },
        { name: "tag", in: "query", required: true, schema: { type: "integer" } },
      ],
      get,
      patch: { ...write, operationId: "editUser" },
      delete: { operationId: "unselected", parameters: [{ in: "cookie", name: "token" }] },
    },
    "/users": { post: write },
  },
  components: {
    parameters: { UserId: id },
    requestBodies: {
      Create: {
        required: true,
        content: { "application/json": { schema: { $ref: "#/components/schemas/User" } } },
      },
    },
    schemas: {
      User: {
        type: "object",
        required: ["name"],
        additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1 },
          parent: { $ref: "#/components/schemas/User" },
          nickname: { type: "string", nullable: true },
        },
      },
      Unused: { description: "private unselected type" },
    },
  },
};

it("only selected operations are published and path/query/body routing agrees across CLI and both MCP modes", async () => {
  const tools = fromOpenAPI({
    name: "directory",
    spec,
    include: ["getUser", "createUser", "editUser"],
    overrides: {
      getUser: { name: "find", positionalArgs: ["id"] },
      createUser: { name: "create" },
      editUser: { name: "edit" },
    },
  });
  const requests: Request[] = [];
  const runtime = createRuntime({
    tools,
    fetch: async (url, init) => {
      const request = new Request(String(url), init);
      requests.push(request);
      return Response.json({ saved: true });
    },
  });
  const direct = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
  const meta = createHttpMcpHandler({ ...app, runtime, mode: "meta" });
  try {
    const listing = (await list(direct))!;
    expect(listing.map((t) => t.name)).toEqual([
      "directory_find",
      "directory_create",
      "directory_edit",
    ]);
    expect(JSON.stringify(listing)).not.toContain("private unselected type");
    expect(JSON.stringify(listing)).not.toContain("#/components");
    const cli = createCli({ name: "demo", runtime });
    let out = "";
    const io = {
      stdout: {
        write(s: string) {
          out += s;
        },
      },
      stderr: {
        write(s: string) {
          out += s;
        },
      },
    };
    expect(
      await cli.execute(["directory", "find", "0042", "--tag", "a", "--tag", "b", "--json"], io),
    ).toBe(0);
    expect(JSON.parse(out).data).toEqual({ saved: true });
    expect(requests.pop()?.url).toBe(baseUrl + "/users/0042?tag=a&tag=b");
    const input = { name: "Ada", nickname: null, parent: { name: "Eve" } };
    for (const mcp of [direct, meta]) {
      const invoke = (op: string, input: JsonSchema, confirmed = false, dryRun = false) =>
        mcp === direct
          ? call(mcp, "directory_" + op, { ...input, _confirm: confirmed, _dryRun: dryRun })
          : call(mcp, "invoke_tool", { name: "directory." + op, input, confirmed, dryRun });
      expect((await invoke("create", input)).error?.subtype).toBe("high_risk_write");
      expect((await invoke("create", input, false, true)).data).toEqual({
        preview: { method: "POST", path: "/users", body: input },
      });
      for (const bad of [
        {},
        { name: "" },
        { name: "a", parent: { name: 0 } },
        { ...input, other: true },
      ]) {
        expect((await invoke("create", bad, true)).error?.subtype).toBe("invalid_argument");
      }
      expect(requests).toHaveLength(0);
      expect((await invoke("create", input, true)).data).toEqual({ saved: true });
      expect(await requests.pop()!.json()).toEqual(input);
      expect((await invoke("edit", { id: "4", tag: 1, body: input }, true)).data).toEqual({
        saved: true,
      });
      const patch = requests.pop()!;
      expect(patch.method).toBe("PATCH");
      expect(patch.url).toBe(baseUrl + "/users/4?tag=1");
      expect(await patch.json()).toEqual(input);
    }
  } finally {
    await Promise.all([direct.close(), meta.close()]);
  }
});

it("JSON, YAML and object documents expose the same allowlisted operation IDs and role defaults", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-kit-import-"));
  try {
    const json = join(dir, "api.json"),
      yaml = join(dir, "api.yaml");
    const api = {
      openapi: "3.1.0",
      paths: {
        "/status": { get: { operationId: "readStatus" } },
        "/changes": { post: { operationId: "pushChanges" } },
      },
    };
    writeFileSync(json, JSON.stringify(api));
    writeFileSync(
      yaml,
      "openapi: 3.1.0\npaths:\n  /status:\n    get:\n      operationId: readStatus\n  /changes:\n    post:\n      operationId: pushChanges\n",
    );
    for (const spec of [api, json, yaml]) {
      const tools = fromOpenAPI({ spec, baseUrl, include: ["pushChanges", "readStatus"] });
      expect(tools.map((t) => [t.descriptor.name, t.descriptor.policy])).toEqual([
        ["push-changes", { mode: "write", confirmation: "required", dryRun: true }],
        ["read-status", { mode: "read" }],
      ]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("invalid or ambiguous selections fail before registration instead of silently changing the request", () => {
  const include = ["getUser"];
  for (const names of [[], ["GetUser"], ["getUser", "getUser"], ["unselected"]]) {
    expect(() => fromOpenAPI({ spec, include: names })).toThrow();
  }
  expect(() => fromOpenAPI({ spec, include, overrides: { typo: { name: "other" } } })).toThrow();
  expect(() =>
    fromOpenAPI({ spec, include, auth: { type: "bearer", token: "fixture" } }),
  ).toThrow();
  for (const paths of [
    { "/users": { get }, "/other": { get } },
    { "/users/{missing}": { get } },
    { "/users": { get: { ...get, parameters: [id] } } },
    { "/users": { get: { ...get, parameters: [{ ...id, in: "header" }] } } },
    { "/users": { get: { ...get, parameters: [{ ...id, in: "query", style: "deepObject" }] } } },
    { "/users": { get: { ...get, parameters: [{ $ref: "external.json#/Thing" }] } } },
    {
      "/users": {
        get: { ...get, parameters: [{ ...id, in: "query", schema: { $ref: "#/missing" } }] },
      },
    },
    { "/users": { post: { ...get, requestBody: { content: { "multipart/form-data": {} } } } } },
    { "/users": { get: { ...get, requestBody: write.requestBody } } },
  ])
    expect(() => fromOpenAPI({ spec: { ...spec, paths }, include })).toThrow();
  const collision = {
    ...spec,
    paths: { "/users": { get }, "/other": { get: { operationId: "get-user" } } },
  };
  expect(() => fromOpenAPI({ spec: collision, include: ["getUser", "get-user"] })).toThrow();
});

it("omitted and supplied JSON bodies stay distinct for optional OpenAPI writes", async () => {
  const requests: Request[] = [];
  const tools = fromOpenAPI({
    spec: {
      openapi: "3.1.0",
      servers: [{ url: "https://top.example" }],
      paths: {
        "/save": {
          servers: [{ url: "https://path.example" }],
          post: {
            operationId: "save",
            servers: [{ url: baseUrl }],
            requestBody: {
              content: {
                "application/json": {
                  schema: { type: "object", properties: { label: { type: ["string", "null"] } } },
                },
              },
            },
          },
        },
      },
    },
    include: ["save"],
  });
  const runtime = createRuntime({
    tools,
    fetch: async (url, init) => {
      requests.push(new Request(String(url), init));
      return new Response(null, { status: 204 });
    },
  });
  for (const body of [undefined, {}, { label: null }, { label: "hello" }]) {
    const input = body === undefined ? {} : { body };
    const result = await runtime.invoke({ tool: "save", confirmed: true, input });
    expect(result).toMatchObject({ ok: true, data: null });
    const request = requests.pop()!;
    expect(request.url).toBe(baseUrl + "/save");
    expect(await request.text()).toBe(body === undefined ? "" : JSON.stringify(body));
  }
});

it("request schemas exclude server-owned properties even when a response requires them", async () => {
  for (const openapi of ["3.0.3", "3.1.0"]) {
    const schemas = {
      Key: { type: "string", readOnly: true },
      User: {
        type: "object",
        properties: {
          id: { $ref: "#/components/schemas/Key" },
          stamp: { type: "number", readOnly: true },
          name: { type: "string", writeOnly: true },
        },
        required: ["id", "stamp", "name"],
      },
    };
    const tools = fromOpenAPI({
      spec: { ...spec, openapi, components: { ...spec.components, schemas } },
      include: ["createUser"],
    });
    const bodies: unknown[] = [];
    const runtime = createRuntime({
      tools,
      fetch: async (_, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({});
      },
    });
    for (const input of [
      { name: "Ada" },
      { id: "1", name: "Ada" },
      { stamp: 1, name: "Ada" },
      {},
    ]) {
      const result = await runtime.invoke({ tool: "create-user", confirmed: true, input });
      expect(result.ok).toBe(input.name === "Ada" && Object.keys(input).length === 1);
    }
    expect(bodies).toEqual([{ name: "Ada" }]);
    expect(schemas.User.required).toEqual(["id", "stamp", "name"]);
  }
});

it("query serialization never drops required values or stringifies unsupported object parameters", async () => {
  function load(schema: JsonSchema) {
    const parameters = [{ name: "q", in: "query", required: true, schema }];
    return fromOpenAPI({
      spec: { ...spec, paths: { "/users": { get: { ...get, parameters } } } },
      include: ["getUser"],
    });
  }
  for (const schema of [
    { allOf: [{ type: "object" }] },
    { type: ["string", "object"] },
    { type: "array", items: { type: "object" } },
  ]) {
    expect(() => load(schema)).toThrow();
  }
  for (const schema of [
    { type: "string", nullable: true },
    { type: "array", items: { type: "string", nullable: true } },
  ]) {
    const calls: string[] = [];
    const runtime = createRuntime({
      tools: load(schema),
      fetch: async (url) => {
        calls.push(String(url));
        return Response.json({});
      },
    });
    for (const q of [null, [], [null], ["a", null]]) {
      expect(await runtime.invoke({ tool: "get-user", input: { q } })).toMatchObject({
        ok: false,
        error: { subtype: "invalid_argument" },
      });
    }
    const q = schema.type === "array" ? ["a"] : "a";
    expect((await runtime.invoke({ tool: "get-user", input: { q } })).ok).toBe(true);
    expect(calls).toEqual([baseUrl + "/users?q=a"]);
  }
});

it("unselected external path items do not prevent local operation registration", () => {
  const spec = {
    openapi: "3.1.0",
    paths: { "/api": { get }, "/external": { $ref: "extra.json#/paths/users" } },
  };
  expect(fromOpenAPI({ baseUrl, spec, include: ["getUser"] })[0]?.descriptor.name).toBe("get-user");
  expect(() => fromOpenAPI({ baseUrl, spec, include: ["external"] })).toThrow();
});

it("a provider's cursor spelling stays private while CLI and MCP exchange opaque nextToken values", async () => {
  const pagination = { cursor: "after", items: "records", nextToken: "next" };
  const tools = fromOpenAPI({
    spec: {
      ...spec,
      paths: {
        "/feed": {
          get: {
            operationId: "feed",
            parameters: [
              { name: "after", in: "query", schema: { type: "string" } },
              { name: "filter", in: "query", schema: { type: "string" } },
            ],
          },
        },
      },
    },
    include: ["feed"],
    pagination,
  });
  const pages: string[] = [];
  const runtime = createRuntime({
    tools,
    fetch: async (url) => {
      const params = new URL(String(url)).searchParams;
      pages.push(JSON.stringify(Object.fromEntries(params)));
      if (params.get("filter") === "bad") return Response.json({ records: [], next: 1 });
      return Response.json(
        params.has("after") ? { records: [2], next: null } : { records: [1], next: "007+" },
      );
    },
  });
  const direct = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
  try {
    const page = await call(direct, "feed", { filter: "ok" });
    expect(page).toMatchObject({
      data: [1],
      meta: { pagination: { complete: false, nextToken: "007+" } },
    });
    expect(await call(direct, "feed", { filter: "bad" })).toMatchObject({
      error: { subtype: "invalid_pagination" },
    });
    pages.length = 0;
    let out = "";
    const cli = createCli({ name: "news", runtime });
    const result = await cli.execute(["feed", "--filter", "ok", "--all", "--json"], {
      stdout: {
        write(s) {
          out += s;
        },
      },
      stderr: {
        write(s) {
          out += s;
        },
      },
    });
    expect(result, out).toBe(0);
    expect(JSON.parse(out).data).toEqual([1, 2]);
    expect(pages.map((s) => JSON.parse(s))).toEqual([
      { filter: "ok" },
      { filter: "ok", after: "007+" },
    ]);
  } finally {
    await direct.close();
  }
});

it("integer path IDs reach the exact target or fail before any HTTP dispatch", async () => {
  for (const type of ["integer", "string"]) {
    const seen: string[] = [];
    const tools = fromOpenAPI({
      spec: {
        ...spec,
        paths: {
          "/users/{id}": {
            delete: {
              operationId: "remove",
              parameters: [
                { ...id, schema: type === "integer" ? { type, format: "int64" } : { type } },
              ],
            },
          },
        },
      },
      include: ["remove"],
      overrides: { remove: { positionalArgs: ["id"] } },
    });
    const runtime = createRuntime({
      tools,
      fetch: async (url) => {
        seen.push(String(url));
        return Response.json({});
      },
    });
    const cli = createCli({ ...app, runtime });
    const io = { stdout: { write() {} }, stderr: { write() {} } };
    const mcp = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
    try {
      for (const sign of [-1n, 1n])
        for (const delta of [-2n, -1n, 0n, 1n, 2n]) {
          const raw = String(sign * (2n ** 53n + delta));
          const valid = type === "string" || delta < 0n;
          const input = type === "string" ? { id: raw } : { id: Number(raw) };
          const document = type === "string" ? JSON.stringify(input) : '{"id":' + raw + "}";
          const expected = valid ? [baseUrl + "/users/" + raw] : [];
          for (const args of [[raw], ["--id", raw], ["--input", document]]) {
            const code = await cli.execute(["remove", "--yes", ...args], io);
            expect(seen.splice(0), raw).toEqual(expected);
            expect(code).toBe(valid ? 0 : 2);
          }
          const result = await call(mcp, "remove", { ...input, _confirm: true });
          expect(!result.error).toBe(valid);
          expect(seen.splice(0)).toEqual(expected);
          expect((await runtime.invoke({ tool: "remove", input, confirmed: true })).ok).toBe(valid);
          expect(seen.splice(0)).toEqual(expected);
        }
    } finally {
      await mcp.close();
    }
  }
});

it("read-only inputs stay forbidden across references and allOf without changing other uses", async () => {
  const ref = (name: string) => ({ $ref: "#/components/schemas/" + name });
  const stamp = { type: "string", readOnly: true };
  for (const schema of [stamp, { allOf: [{ type: "string" }, { readOnly: true }] }, ref("Alias")]) {
    const props = { properties: { stamp: schema, name: { type: "string" } } };
    const required = { required: ["stamp", "name"] };
    for (const User of [
      { ...props, ...required },
      { allOf: [props, ref("Required")] },
      { ...required, allOf: [props] },
    ]) {
      const schemas = {
        User,
        Alias: { ...ref("ID"), readOnly: true },
        ID: { type: "string" },
        Required: required,
      };
      const tools = fromOpenAPI({
        spec: { ...spec, openapi: "3.1.0", components: { ...spec.components, schemas } },
        include: ["createUser"],
      });
      const bodies: unknown[] = [];
      const runtime = createRuntime({
        tools,
        fetch: async (_, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          return Response.json({});
        },
      });
      const mcp = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
      try {
        for (const input of [{ name: "Ada" }, { name: "Ada", stamp: "1" }, { stamp: "1" }, {}]) {
          const ok = Object.hasOwn(input, "name") && !Object.hasOwn(input, "stamp");
          for (const dryRun of [true, false]) {
            const result = await runtime.invoke({
              tool: "create-user",
              input,
              dryRun,
              confirmed: true,
            });
            expect(result.ok, JSON.stringify(User)).toBe(ok);
            expect(bodies.splice(0)).toEqual(ok && !dryRun ? [input] : []);
          }
          const direct = await call(mcp, "create-user", { ...input, _confirm: true });
          expect(!direct.error).toBe(ok);
          expect(bodies.splice(0)).toEqual(ok ? [input] : []);
        }
      } finally {
        await mcp.close();
      }
      expect(required.required).toEqual(["stamp", "name"]);
    }
  }
});

it("generated help and runnable previews omit forbidden fields, including nested fields", async () => {
  const props = { stamp: { type: "string", readOnly: true }, name: { type: "string" } };
  const profile = {
    properties: { user: { type: "object", properties: props, required: ["stamp", "name"] } },
  };
  const owner = { properties: { user: { type: "object", properties: { stamp: props.stamp } } } };
  for (const User of [
    { type: "object", properties: props, required: Object.keys(props) },
    { type: "object", ...profile, required: ["user"] },
    ...[
      [owner, profile],
      [profile, owner],
    ].map((allOf) => ({ type: "object", required: ["user"], allOf })),
  ]) {
    const schemas = { User };
    const tools = fromOpenAPI({
      spec: { ...spec, components: { ...spec.components, schemas } },
      include: ["createUser"],
    });
    const cli = createCli({ ...app, tools });
    let out = "";
    const io = {
      stdout: {
        write: (s: string) => {
          out += s;
        },
      },
      stderr: { write() {} },
    };
    for (const flag of ["--help", "--examples"]) {
      out = "";
      expect(await cli.execute(["create-user", flag], io)).toBe(0);
      expect(out).not.toContain("stamp");
    }
    const example = out.match(/--dry-run --input '(.+)'/)![1]!;
    expect(await cli.execute(["create-user", "--dry-run", "--input", example], io)).toBe(0);
  }
});

it("selected operation IDs must stay unique when a path item moves to a resolvable file", () => {
  const url = "https://schema.example/other.json";
  for (const reverse of [true, false])
    for (const external of [true, false]) {
      const other = { post: { operationId: "getUser" } };
      const entries = [
        ["/first", { get }],
        ["/second", external ? { $ref: url } : other],
      ];
      const paths = Object.fromEntries(reverse ? entries.reverse() : entries);
      expect(() =>
        fromOpenAPI({
          spec: { ...spec, paths },
          include: ["getUser"],
          resolveDocument: () => other,
        }),
      ).toThrow("Duplicate operationId");
    }
});

it("a forbidden exact spelling cannot turn into a writable alias or a negation", async () => {
  const props = {
    "credit-limit": { type: "string", readOnly: true },
    "no-active": { type: "boolean", readOnly: true },
    creditLimit: { type: "integer" },
    active: { type: "boolean" },
  };
  for (const properties of [props, Object.fromEntries(Object.entries(props).reverse())]) {
    const tools = fromOpenAPI({
      spec: {
        ...spec,
        components: { ...spec.components, schemas: { User: { type: "object", properties } } },
      },
      include: ["createUser"],
    });
    const writes: unknown[] = [];
    const runtime = createRuntime({
      tools,
      fetch: async (_, init) => {
        writes.push(JSON.parse(String(init?.body)));
        return Response.json({});
      },
    });
    const cli = createCli({ ...app, runtime });
    const io = { stdout: { write() {} }, stderr: { write() {} } };
    for (const flag of ["--credit-limit=42", "--no-active"]) {
      expect(await cli.execute(["create-user", "--yes", flag], io)).toBe(2);
      expect(writes).toEqual([]);
    }
    expect(
      await cli.execute(["create-user", "--yes", "--creditLimit=42", "--active=false"], io),
    ).toBe(0);
    expect(writes).toEqual([{ creditLimit: 42, active: false }]);
  }
});
