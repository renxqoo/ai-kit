import { expect, it } from "bun:test";
import { createHttpCatalog, createRuntime, defineService, defineTool } from "@myriosx/toolkit/core";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import Ajv2020 from "ajv/dist/2020.js";
import * as z from "zod";
import { createHttpMcpHandler } from "../index.js";
import { app, call, list } from "./http-fixture.js";

it("meta invocation never ignores misplaced write controls, including a direct-mode preview", async () => {
  let writes = 0;
  const runtime = createRuntime({
    tools: [
      defineTool({
        name: "create",
        input: z.looseObject({}),
        policy: { mode: "write", dryRun: true },
        run(_, data) {
          writes++;
          return { data };
        },
      }),
    ],
  });
  for (const mode of ["meta", "adaptive"] as const) {
    const mcp = createHttpMcpHandler({ ...app, mode, adaptiveThreshold: 0, runtime });
    try {
      const published = (await list(mcp))!.find((t) => t.name === "invoke_tool")!;
      const validate = new AjvJsonSchemaValidator().getValidator(published.inputSchema);
      for (const field of ["_dryRun", "_confirm", "_idempotencyKey", "dry_run", "dryrun"]) {
        const input = { [field]: field === "_idempotencyKey" ? "key" : true };
        const invalid = { name: "create", ...input };
        const result = await call(mcp, "invoke_tool", invalid);
        expect(writes).toBe(0);
        expect(result.error?.subtype).toBe("invalid_argument");
        expect(validate(invalid).valid).toBe(false);
        const valid = { name: "create", input, dryRun: true };
        expect(validate(valid).valid).toBe(true);
        expect(await call(mcp, "invoke_tool", valid)).toMatchObject({ data: { preview: input } });
        expect(writes).toBe(0);
      }
    } finally {
      await mcp.close();
    }
  }
});

it("direct writes reject misplaced meta controls but honor explicitly declared business fields", async () => {
  for (const [field, value] of [
    ["dryRun", true],
    ["confirmed", true],
    ["idempotencyKey", "key"],
  ] as const) {
    for (const declared of [false, true]) {
      const writes: unknown[] = [];
      const runtime = createRuntime({
        tools: [
          defineTool({
            name: "submit",
            input: z.object(declared ? { [field]: z.unknown() } : {}),
            policy: { mode: "write", dryRun: true },
            run(_, data) {
              writes.push(data);
              return { data };
            },
          }),
        ],
      });
      const mcp = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
      try {
        const [published] = (await list(mcp))!;
        const validate = new AjvJsonSchemaValidator().getValidator(published!.inputSchema);
        const input = { [field]: value };
        const result = await call(mcp, "submit", input);
        expect(writes).toEqual(declared ? [input] : []);
        expect(validate(input).valid).toBe(declared);
        if (declared) expect(result.data).toEqual(input);
        else expect(result.error?.subtype).toBe("invalid_argument");
        const valid = { ...(declared ? input : {}), _dryRun: true };
        expect(validate(valid).valid).toBe(true);
        expect((await call(mcp, "submit", valid)).meta?.dryRun).toBe(true);
        expect(writes).toHaveLength(Number(declared));
      } finally {
        await mcp.close();
      }
    }
  }
});

it("merely mentioning a meta control in a condition never enables an accidental direct write", async () => {
  for (const name of ["dryRun", "confirmed", "idempotencyKey"]) {
    const input = { [name]: name === "idempotencyKey" ? "key" : true };
    for (const inputSchema of [
      { not: { required: [name, "label"] } },
      { if: { required: [name] }, then: { properties: { [name]: true } } },
      { dependentRequired: { label: [name] } },
      { dependentSchemas: { [name]: true } },
    ]) {
      let writes = 0;
      const runtime = createRuntime({
        tools: defineService({
          operations: [{ name: "save", inputSchema, policy: { mode: "write", dryRun: true } }],
          invoke(_, data) {
            writes++;
            return { data };
          },
        }),
      });
      const direct = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
      try {
        const valid = new Ajv2020({ strict: false }).compile((await list(direct))![0]!.inputSchema);
        const result = await call(direct, "save", input);
        expect(writes).toBe(0);
        expect(result.error?.subtype).toBe("invalid_argument");
        expect(valid(input)).toBe(false);
        const preview = { input, _dryRun: true };
        expect(valid(preview)).toBe(true);
        expect((await call(direct, "save", preview)).data).toEqual({ preview: input });
        expect(writes).toBe(0);
      } finally {
        await direct.close();
      }
    }
  }
});

it("read tools preserve open dictionary fields in direct and meta calls", async () => {
  const runtime = createRuntime({
    tools: [
      defineTool({
        name: "query",
        input: z.looseObject({}),
        run: (_, data) => ({ data }),
      }),
    ],
  });
  for (const mode of ["meta", "direct"] as const) {
    const mcp = createHttpMcpHandler({ ...app, mode, runtime });
    try {
      for (const value of ["label", false, 42]) {
        const input = { _confirm: value, _idempotencyKey: value, filter: 1 };
        const result =
          mode === "direct"
            ? await call(mcp, "query", input)
            : await call(mcp, "invoke_tool", { name: "query", input });
        expect(result.data).toEqual(input);
      }
    } finally {
      await mcp.close();
    }
  }
});

it("a test mentioning _dryRun does not declare a business field on a read", async () => {
  const tools = defineService({
    operations: [
      {
        name: "query",
        policy: { mode: "read" },
        inputSchema: { not: { required: ["_dryRun", "id"] } },
      },
      {
        name: "explicit",
        policy: { mode: "read" },
        inputSchema: { properties: { _dryRun: { type: "boolean" } } },
      },
    ],
    invoke: (_, data) => ({ data }),
  });
  const direct = createHttpMcpHandler({
    ...app,
    runtime: createRuntime({ tools }),
    mode: "direct",
  });
  try {
    for (const _dryRun of [true, false]) {
      const result = await call(direct, "query", { _dryRun });
      if (_dryRun) expect(result.error?.subtype).toBe("dry_run_not_supported");
      else expect(result.data).toEqual({});
      expect((await call(direct, "explicit", { _dryRun })).data).toEqual({ _dryRun });
    }
  } finally {
    await direct.close();
  }
});

it("direct write controls remain separate from all nonempty subsets of colliding business fields", async () => {
  const fields = ["_dryRun", "_confirm", "_idempotencyKey"];
  for (let mask = 1; mask < 1 << fields.length; mask++) {
    const selected = fields.filter((_, index) => mask & (1 << index));
    const shape = Object.fromEntries(selected.map((key) => [key, z.boolean().optional()]));
    const input = Object.fromEntries(selected.map((key) => [key, key === "_dryRun"]));
    const writes: unknown[] = [];
    const write = defineTool({
      name: "orders.cancel",
      description: "Cancel order",
      input: z.object(shape),
      policy: {
        mode: "write",
        dryRun: true,
        confirmation: mask & 2 ? "required" : "none",
        idempotency: mask & 4 ? "required" : "optional",
      },
      run(ctx, data) {
        writes.push({ data, key: ctx.idempotencyKey });
        return { data };
      },
    });
    const mcp = createHttpMcpHandler({
      ...app,
      runtime: createRuntime({ tools: [write] }),
      mode: "direct",
    });
    try {
      // Legacy flat callers must never trigger a write by requesting a preview.
      await call(mcp, "orders_cancel", { _dryRun: true });
      expect(writes).toEqual([]);
      const tools = await list(mcp);
      expect(tools?.[0]?.inputSchema).toMatchObject({
        properties: { input: write.descriptor.inputSchema, _dryRun: { type: "boolean" } },
        required: ["input"],
      });
      const preview = await call(mcp, "orders_cancel", { input, _dryRun: true });
      expect(preview.meta?.dryRun).toBe(true);
      expect(preview.data).toEqual({ preview: input });
      await call(mcp, "orders_cancel", {
        input,
        unexpected: 1,
        _confirm: true,
        _idempotencyKey: "key",
      });
      expect(writes).toEqual([]);
      const done = await call(mcp, "orders_cancel", {
        input,
        _confirm: true,
        _idempotencyKey: "key",
      });
      expect(done.data).toEqual(input);
      expect(writes).toEqual([{ data: input, key: "key" }]);
    } finally {
      await mcp.close();
    }
  }
});

it("R3b: read tools reject previews without dispatching in every exposure mode", async () => {
  for (const mode of ["direct", "adaptive", "meta"] as const) {
    const calls: string[] = [];
    const runtime = createRuntime({
      catalog: createHttpCatalog({
        baseUrl: "https://gateway.example",
        fetch: async () =>
          Response.json({ version: "1", tools: [{ name: "docs.read", policy: { mode: "read" } }] }),
      }),
      invoker: {
        async invoke(tool) {
          calls.push(tool.name);
          return { data: { read: true } };
        },
      },
    });
    const mcp = createHttpMcpHandler({ ...app, runtime, mode, adaptiveThreshold: 0 });
    try {
      for (const dryRun of [true, false, undefined]) {
        calls.length = 0;
        const result =
          mode === "direct"
            ? await call(mcp, "docs_read", { _dryRun: dryRun })
            : await call(mcp, "invoke_tool", { name: "docs.read", dryRun });
        if (dryRun) expect(result.error?.subtype).toBe("dry_run_not_supported");
        else expect(result.data).toEqual({ read: true });
        expect(calls).toEqual(dryRun ? [] : ["docs.read"]);
      }
    } finally {
      await mcp.close();
    }
  }
});
