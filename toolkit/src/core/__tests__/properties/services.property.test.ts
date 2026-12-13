import { expect, it } from "bun:test";
import { createRuntime } from "../../runtime/index.js";
import { defineService, type ServiceOperation } from "../../tool/contract-entry.js";
import { forAll } from "../pbt.js";

const inputSchema = {
  type: "object",
  properties: { id: { type: "integer", minimum: 1 } },
  required: ["id"],
  additionalProperties: false,
};

it("independent services can bind the same operation names without sharing private routing or guessing results", async () => {
  await forAll({ runs: 25 }, async (rng, iteration) => {
    const method = "Vendor/Fetch_" + iteration;
    const key = rng.int(1, 100);
    const name = rng.string("abcdef", 1, 8);
    const namespaces = ["a." + name, "b." + name];
    const calls: string[] = [];
    const runtime = createRuntime({
      tools: namespaces.flatMap((namespace) =>
        defineService({
          namespace,
          operations: [
            { name: "find", method, inputSchema, policy: { mode: "read" } },
            { name: "count", method: "COUNT", inputSchema, policy: { mode: "read" } },
          ],
          invoke(operation, input, ctx) {
            calls.push(namespace + "/" + operation.method);
            return {
              data: { id: input.id, ok: false, status: "queued", subject: ctx.auth?.subject },
            };
          },
        }),
      ),
      auth: {
        mode: "local",
        async resolve() {
          return { subject: "person", token: "demo" };
        },
      },
      fetch: async () => {
        throw new Error("No HTTP expected");
      },
    });
    const { tools } = await runtime.listTools();
    expect(tools.map((t) => t.name)).toEqual(
      namespaces.flatMap((n) => [n + ".find", n + ".count"]),
    );
    expect(JSON.stringify(tools)).not.toContain(method);
    for (const namespace of namespaces) {
      const tool = namespace + ".find";
      for (const input of [{}, { id: "1" }, { id: 0 }, { id: key, extra: true }]) {
        expect(await runtime.invoke({ tool, input })).toMatchObject({
          ok: false,
          error: { subtype: "invalid_argument" },
        });
      }
      expect(await runtime.invoke({ tool, input: { id: key } })).toMatchObject({
        ok: true,
        data: { id: key, ok: false, status: "queued", subject: "person" },
      });
      expect((await runtime.invoke({ tool: namespace + ".count", input: { id: key } })).ok).toBe(
        true,
      );
    }
    expect(calls).toEqual(namespaces.flatMap((n) => [n + "/" + method, n + "/COUNT"]));
  });
});

it("the service client is only called after authorization, confirmation and idempotency checks", async () => {
  const calls: string[] = [];
  const tools = defineService({
    operations: [
      {
        name: "change",
        inputSchema,
        policy: {
          mode: "write",
          confirmation: "required",
          idempotency: "required",
          dryRun: true,
          sensitiveFields: ["/id"],
        },
      },
    ],
    invoke(_operation, _input, ctx) {
      calls.push(String(ctx.idempotencyKey));
      return { data: null };
    },
  });
  const runtime = createRuntime({
    tools,
    plugins: [
      {
        name: "workspace",
        beforeInvoke(event) {
          if (event.traceId === "deny") throw new Error("unavailable");
        },
      },
    ],
  });
  for (const confirmed of [true, false])
    for (const idempotencyKey of ["test", undefined]) {
      for (const traceId of ["deny", "allow"]) {
        const request = { tool: "change", input: { id: 99 }, confirmed, idempotencyKey, traceId };
        const preview = await runtime.invoke({ ...request, dryRun: true });
        if (traceId === "allow")
          expect(preview).toMatchObject({
            ok: true,
            data: { preview: { id: "[REDACTED]" } },
            meta: { dryRun: true },
          });
        else expect(preview.ok).toBe(false);
        expect((await runtime.invoke(request)).ok).toBe(
          confirmed && !!idempotencyKey && traceId === "allow",
        );
      }
    }
  expect(calls).toEqual(["test"]);
  expect(() => createRuntime({ tools: [...tools, ...tools] })).toThrow(/Duplicate local tool/);
});

it("malformed service registrations cannot silently omit the public input or read/write contract", () => {
  const register = (raw: unknown) =>
    defineService({ operations: [raw as ServiceOperation], invoke: () => ({ data: null }) });
  for (const policy of [undefined, {}, { mode: "other" }]) {
    expect(() => register({ name: "test", inputSchema, policy })).toThrow(/policy/);
  }
  for (const schema of [undefined, null, 42, [], { type: "string" }]) {
    expect(() => register({ name: "test", inputSchema: schema, policy: { mode: "read" } })).toThrow(
      /schema/,
    );
  }
});

it("class-based client bindings retain their prototype, identity and public getters", async () => {
  class Method {
    readonly policy = { mode: "read" } as const;
    readonly inputSchema = inputSchema;
    readonly name = "find";
    get description() {
      return "Read one object";
    }
    constructor(private readonly version: number) {}
    route() {
      return "FetchV" + this.version;
    }
  }
  await forAll({ runs: 8 }, async (rng) => {
    const version = rng.int(1, 300);
    const method = new Method(version);
    const registry = new Map([[method, version]]);
    const runtime = createRuntime({
      tools: defineService({
        namespace: "client",
        operations: [method],
        invoke(op) {
          return { data: { route: op.route(), version: registry.get(op) } };
        },
      }),
    });
    expect(await runtime.invoke({ tool: "client.find", input: { id: 1 } })).toMatchObject({
      ok: true,
      data: { route: "FetchV" + version, version },
    });
    expect(await runtime.describeTool("client.find")).toMatchObject({
      description: "Read one object",
    });
  });
});

it("service names and namespaces must be valid before concatenation", () => {
  const valid = { name: "find", inputSchema, policy: { mode: "read" } } as const;
  const invoke = () => ({ data: null });
  for (const bad of [undefined, null, true, false, [], {}, "", ".find", "a.", "x/y"]) {
    const op = { ...valid, name: bad as string };
    for (const namespace of ["team", undefined]) {
      expect(() => defineService({ namespace, operations: [op], invoke })).toThrow(
        expect.objectContaining({ subtype: "invalid_tool_name" }),
      );
    }
    if (bad !== undefined) {
      expect(() =>
        defineService({ namespace: bad as string, operations: [valid], invoke }),
      ).toThrow(expect.objectContaining({ subtype: "invalid_tool_name" }));
    }
  }
});

it("a service instance can resolve deadlines and invoke operations using its own state", async () => {
  class Client {
    #clientId = "existing-sdk";
    #calls: number[] = [];
    readonly operations = [
      { name: "read", inputSchema, policy: { mode: "read" }, timeout: 1000 },
    ] as const;
    executionLimit(op: (typeof this.operations)[number], input: Record<string, unknown>) {
      this.#calls.push(Number(input.id));
      return { timeoutMs: op.timeout };
    }
    invoke() {
      return { data: { client: this.#clientId, ids: this.#calls } };
    }
  }
  const runtime = createRuntime({ tools: defineService(new Client()) });
  expect(await runtime.invoke({ tool: "read", input: { id: 1 } })).toMatchObject({
    ok: true,
    data: { client: "existing-sdk", ids: [1] },
  });
});
