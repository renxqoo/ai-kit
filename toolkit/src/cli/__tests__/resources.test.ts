import { expect, test } from "bun:test";
import { z } from "zod";
import { createCli, defineResource } from "../index.js";
import { createRuntime } from "../../core/runtime/index.js";

const baseUrl = "https://api.example.test";
const schema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1),
  email: z.email(),
  active: z.boolean().default(true),
});

test("one resource generates ordinary tools, preserves transformations and only sends supplied PATCH fields", async () => {
  const users = defineResource({
    name: "users",
    path: "/users",
    baseUrl,
    schema,
    sensitiveFields: ["/email"],
    operations: { delete: false, list: { path: "/people" } },
  });
  const seen: unknown[] = [];
  const runtime = createRuntime({
    tools: users,
    fetch: async (url, options) => {
      seen.push([
        options?.method,
        String(url),
        options?.body ? JSON.parse(String(options.body)) : null,
      ]);
      return Response.json({ id: "42" });
    },
  });
  const app = createCli({ name: "company", resources: [users] });
  expect((await app.runtime.listTools()).tools.map((t) => t.name).sort()).toEqual([
    "users.create",
    "users.get",
    "users.list",
    "users.update",
  ]);
  const call = (op: string, input: Record<string, unknown>, confirmed = true, dryRun = false) =>
    runtime.invoke({ tool: "users." + op, input, confirmed, dryRun });
  const body = { name: " Ada ", email: "ada@example.com" };
  for (const [op, input] of [
    ["update", { id: "42" }],
    ["create", { ...body, id: "42" }],
    ["update", { id: "42", email: "bad" }],
    ["get", {}],
  ] as const)
    expect(await call(op, input)).toMatchObject({ ok: false, error: { category: "validation" } });
  expect(await call("create", body, false)).toMatchObject({
    ok: false,
    error: { category: "confirmation" },
  });
  const preview = await call("create", body, false, true);
  expect(preview).toMatchObject({ ok: true, meta: { dryRun: true } });
  expect(JSON.stringify(preview)).not.toContain(body.email);
  expect(seen).toEqual([]);
  expect((await call("create", body)).ok).toBe(true);
  expect((await call("update", { id: "42", name: "  Bob " })).ok).toBe(true);
  expect((await call("list", {})).ok).toBe(true);
  expect(seen).toEqual([
    ["POST", baseUrl + "/users", { ...body, name: "Ada", active: true }],
    ["PATCH", baseUrl + "/users/42", { name: "Bob" }],
    ["GET", baseUrl + "/people", null],
  ]);
});

test("resource and operation masks are additive, and referenced read-only fields stay out of writes", async () => {
  const tools = defineResource({
    name: "users",
    path: "/users",
    baseUrl,
    schema: {
      type: "object",
      $defs: { stamp: { type: "string", readOnly: true } },
      properties: {
        id: { type: "integer" },
        email: { type: "string" },
        name: { type: "string" },
        created: { $ref: "#/$defs/stamp" },
        updated: { allOf: [{ readOnly: true }, { type: "string" }] },
      },
      required: ["id", "email", "name", "created", "updated"],
    },
    sensitiveFields: ["/email"],
    operations: {
      create: {
        policy: {
          mode: "write",
          confirmation: "required",
          dryRun: true,
          sensitiveFields: ["/name"],
        },
      },
    },
  });
  const runtime = createRuntime({ tools });
  const preview = await runtime.invoke({
    tool: "users.create",
    input: { name: "private-name", email: "private@email.dev" },
    dryRun: true,
  });
  expect(preview.ok).toBe(true);
  expect(JSON.stringify(preview)).not.toContain("private");
  for (const key of ["created", "updated"]) {
    expect(
      await runtime.invoke({
        tool: "users.update",
        input: { id: 1, [key]: "overwritten" },
        dryRun: true,
      }),
    ).toMatchObject({ ok: false, error: { category: "validation" } });
  }
});

test("custom identifiers and HTTP observers preserve request privacy and cannot change write results", async () => {
  const tools = defineResource({
    name: "teams",
    path: "/teams",
    baseUrl,
    idField: "teamId",
    schema: z.object({ teamId: z.int(), name: z.string() }),
    auth: { type: "bearer", token: "hidden-token" },
    operations: { update: { method: "PUT" }, delete: false },
  });
  const sent: string[] = [];
  const runtime = createRuntime({
    tools,
    fetch: async (url, init) => {
      sent.push(String(url));
      expect(init?.method).toBe("PUT");
      expect(JSON.parse(String(init?.body))).toEqual({ name: "hidden-name" });
      return Response.json({ ok: true }, { status: 201 });
    },
  });
  const events: unknown[] = [];
  const result = await runtime.invoke({
    tool: "teams.update",
    confirmed: true,
    input: { teamId: 42, name: "hidden-name" },
    onHttp(event) {
      events.push(event);
      throw new Error("diagnostic observer failed");
    },
  });
  expect(result.ok).toBe(true);
  expect(sent).toEqual([baseUrl + "/teams/42"]);
  expect(events).toEqual([
    { origin: baseUrl, method: "PUT", status: 201, durationMs: expect.any(Number) },
  ]);
});

test("each batch row runs field refinements exactly once, including async validation", async () => {
  const seen: string[] = [];
  const users = defineResource({
    name: "users",
    path: "/users",
    baseUrl,
    schema: z.object({
      id: z.int(),
      name: z.string().refine(async (value) => {
        seen.push(value);
        await Promise.resolve();
        return value !== "invalid";
      }),
    }),
  });
  const app = createCli({ name: "co", resources: [users] });
  const input = [{ name: "a" }, { name: "invalid" }, { name: "b" }];
  const code = await app.execute(
    ["users", "create", "--dry-run", "--input", JSON.stringify(input)],
    {
      stdout: { write() {} },
      stderr: { write() {} },
    },
  );
  expect(code).toBe(2);
  expect(seen.sort()).toEqual(["a", "b", "invalid"]);
});

test("projecting CRUD inputs preserves root and field references inside retained properties", async () => {
  for (const direct of [true, false]) {
    const schema = {
      type: "object",
      properties: {
        id: { type: "integer" },
        name: { type: "string" },
        parentId: direct ? { $ref: "#/properties/id" } : { $ref: "#/$defs/Key" },
        child: { $ref: "#" },
        literal: { const: { $ref: "#/properties/id" } },
      },
      $defs: { Key: { $ref: "#/properties/id" } },
      required: ["id", "name"],
      additionalProperties: false,
    };
    const tools = defineResource({ baseUrl, name: "nodes", path: "/nodes", schema });
    const runtime = createRuntime({ tools });
    for (const action of ["create", "update"]) {
      for (const child of [{ id: 1, name: "c" }, { name: "c" }, { id: "x", name: "c" }])
        for (const parentId of [2, "2"]) {
          const input = {
            ...(action === "update" ? { id: 3 } : {}),
            name: "parent",
            parentId,
            child,
            literal: { $ref: "#/properties/id" },
          };
          const result = await runtime.invoke({ tool: "nodes." + action, input, dryRun: true });
          expect(result.ok, JSON.stringify(input)).toBe(
            typeof child.id === "number" && typeof parentId === "number",
          );
        }
    }
    expect(schema.properties.child.$ref).toBe("#");
  }
});
