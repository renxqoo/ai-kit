import { expect, it } from "bun:test";
import { createCli } from "@myriosx/toolkit/cli";
import { createHttpCatalog, createRuntime, defineService, defineTool } from "@myriosx/toolkit/core";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import Ajv2020 from "ajv/dist/2020.js";
import * as z from "zod";
import { createHttpMcpHandler } from "../index.js";
import { app, call, list } from "./http-fixture.js";

it("only valid business objects reach a confirmed write through SDK, CLI, direct or meta", async () => {
  const inputSchema = {
    type: "object",
    minProperties: 1,
    maxProperties: 2,
    properties: { ship: { type: "boolean" }, address: { type: "string" } },
    patternProperties: { "^tag": { type: "integer" } },
    additionalProperties: false,
    if: { required: ["ship"], properties: { ship: { const: true } } },
    then: { required: ["address"] },
    else: { not: { required: ["address"] } },
  };
  const writes: unknown[] = [];
  const runtime = createRuntime({
    tools: defineService({
      operations: [
        { name: "order", inputSchema, policy: { mode: "write", confirmation: "required" } },
      ],
      invoke(_, data) {
        writes.push(data);
        return { data };
      },
    }),
  });
  const direct = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
  const meta = createHttpMcpHandler({ ...app, runtime, mode: "meta" });
  const cli = createCli({ ...app, runtime });
  try {
    const ajv = new Ajv2020({ strict: false });
    const business = ajv.compile(inputSchema);
    const published = ajv.compile((await list(direct))![0]!.inputSchema);
    for (const ship of [true, false, undefined]) {
      for (const address of ["City", undefined]) {
        for (const tag of [0, "bad", undefined]) {
          const input = {
            ...(ship === undefined ? {} : { ship }),
            ...(address === undefined ? {} : { address }),
            ...(tag === undefined ? {} : { tag }),
          };
          const valid = business(input);
          const args = { input, _confirm: true };
          expect(published(args), JSON.stringify(args)).toBe(valid);
          const sdk = await runtime.invoke({ tool: "order", input, confirmed: true });
          let body = "";
          const output = {
            write: (s: string) => {
              body += s;
            },
          };
          const code = await cli.execute(
            ["order", "--json", "--yes", "--input", JSON.stringify(input)],
            { stdout: output, stderr: output },
          );
          expect(code).toBe(valid ? 0 : 2);
          for (const result of [
            sdk,
            JSON.parse(body),
            await call(direct, "order", args),
            await call(meta, "invoke_tool", { name: "order", confirmed: true, input }),
          ]) {
            if (valid) expect(result.data).toEqual(input);
            else expect(result.error?.subtype).toBe("invalid_argument");
          }
          expect(writes.splice(0)).toEqual(valid ? [input, input, input, input] : []);
        }
      }
    }
  } finally {
    await Promise.all([direct.close(), meta.close()]);
  }
});

it("a direct control cannot count as a field, trigger a dependency or leak into a recursive child", async () => {
  const rules = [
    { minProperties: 1, maxProperties: 1 },
    { propertyNames: { pattern: "^[a-z]" } },
    { patternProperties: { "^_": { type: "string" } } },
    { if: { required: ["_confirm"] }, then: false },
    { not: { required: ["_confirm"] } },
    { dependentRequired: { _confirm: ["id"] } },
    { dependentSchemas: { _confirm: false } },
    { dependentSchemas: { input: { properties: { input: true }, additionalProperties: false } } },
    { patternProperties: { "^input$": { $ref: "#" } }, additionalProperties: false },
  ];
  for (const rule of rules) {
    const inputSchema = { type: "object", properties: { input: { type: "object" } }, ...rule };
    const runtime = createRuntime({
      tools: defineService({
        operations: [
          {
            name: "update",
            inputSchema,
            policy: { mode: "write", confirmation: "required", dryRun: true },
          },
        ],
        invoke: (_, data) => ({ data }),
      }),
    });
    const direct = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
    try {
      const ajv = new Ajv2020({ strict: false });
      const business = ajv.compile(inputSchema);
      const published = ajv.compile((await list(direct))![0]!.inputSchema);
      for (const input of [
        { input: {} },
        {},
        { input: { _confirm: true } },
        { _confirm: "business" },
      ]) {
        const valid = business(input);
        for (const control of [{ _confirm: true }, { _dryRun: true }]) {
          const args = { _input: input, ...control };
          expect(published(args), JSON.stringify({ rule, args })).toBe(valid);
          const result = await call(direct, "update", args);
          if (valid) expect(result.data).toEqual(control._dryRun ? { preview: input } : input);
          else expect(result.error?.subtype).toBe("invalid_argument");
        }
      }
    } finally {
      await direct.close();
    }
  }
});

it("unrelated patterns, name limits and conditions keep the flat direct write interface", async () => {
  const runtime = createRuntime({
    tools: defineService({
      operations: [
        {
          name: "send",
          policy: { mode: "write", confirmation: "required", dryRun: true },
          inputSchema: {
            propertyNames: { maxLength: 8 },
            patternProperties: { "^tag": { type: "integer" } },
            if: { required: ["tag"] },
            then: { required: ["tag2"] },
            additionalProperties: false,
          },
        },
      ],
      invoke: (_, data) => ({ data }),
    }),
  });
  const direct = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
  try {
    const validate = new Ajv2020({ strict: false }).compile((await list(direct))![0]!.inputSchema);
    for (const input of [{ tag: 0, tag2: 1 }, { tag: 0 }, { tag2: "bad" }]) {
      const valid = input.tag2 === 1;
      for (const control of [{ _dryRun: true }, { _confirm: true }]) {
        const args = { ...input, ...control };
        expect(validate(args)).toBe(valid);
        const result = await call(direct, "send", args);
        if (valid) expect(result.data).toEqual(control._dryRun ? { preview: input } : input);
        else expect(result.error?.subtype).toBe("invalid_argument");
      }
    }
  } finally {
    await direct.close();
  }
});

it("2020-12 tuple validation matches direct and meta calls for each position and length", async () => {
  const runtime = createRuntime({
    tools: [
      defineTool({
        name: "point",
        input: z.object({ point: z.tuple([z.int(), z.boolean()]) }),
        run: (_, data) => ({ data }),
      }),
    ],
  });
  const direct = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
  const meta = createHttpMcpHandler({ ...app, runtime, mode: "meta" });
  try {
    const schema = (await list(direct))![0]!.inputSchema;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    const validate = new Ajv2020().compile(schema);
    for (const x of [0, -1, 1.5, "1"]) {
      for (const y of [true, false, "true"]) {
        for (const point of [[x], [x, y], [x, y, 0]]) {
          const valid = point.length === 2 && Number.isInteger(x) && typeof y === "boolean";
          const input = { point };
          expect(validate(input)).toBe(valid);
          for (const result of [
            await call(direct, "point", input),
            await call(meta, "invoke_tool", { name: "point", input }),
          ]) {
            if (valid) expect(result.data).toEqual(input);
            else expect(result.error?.subtype).toBe("invalid_argument");
          }
        }
      }
    }
  } finally {
    await Promise.all([direct.close(), meta.close()]);
  }
});

it("wrapped tool schemas preserve recursive references and unambiguous business field names", async () => {
  const validator = new AjvJsonSchemaValidator();
  for (const depth of [0, 1, 2]) {
    const names = Array.from({ length: depth }, (_, n) => "_".repeat(n) + "input");
    const properties = {
      _confirm: { $ref: "#/$defs/flag" },
      next: { $ref: "#" },
      ...Object.fromEntries(names.map((n) => [n, { type: "object" }])),
    };
    const inputSchema = {
      type: "object",
      ...[{ properties }, { allOf: [{ properties }] }, { $ref: "#/$defs/fields" }][depth],
      $defs: { flag: { type: "boolean" }, fields: { properties } },
    };
    const catalog = createHttpCatalog({
      baseUrl: "https://gateway.example",
      fetch: async () =>
        Response.json({
          version: "1",
          tools: [
            {
              name: "orders.cancel",
              inputSchema,
              policy: { mode: "write", confirmation: "required" },
            },
          ],
        }),
    });
    let writes = 0;
    const runtime = createRuntime({
      catalog,
      invoker: {
        async invoke(_tool, input) {
          writes++;
          return { data: input };
        },
      },
    });
    const mcp = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
    try {
      const schema = (await list(mcp))![0]!.inputSchema;
      const validate = validator.getValidator(schema);
      const key = "_".repeat(depth) + "input";
      const input = {
        _confirm: false,
        next: { _confirm: true },
        ...Object.fromEntries(names.map((n) => [n, {}])),
      };
      const args = { _confirm: true, [key]: input };
      await call(mcp, "orders_cancel", { ...input, _confirm: true });
      expect(writes).toBe(0);
      expect(validate(args).valid).toBe(true);
      expect(validate({ _confirm: true, [key]: { next: { _confirm: 42 } } }).valid).toBe(false);
      expect((await call(mcp, "orders_cancel", args)).data).toEqual(input);
      expect(writes).toBe(1);
    } finally {
      await mcp.close();
    }
  }
});

it("P9: controls preserve whole-object equality and recursive business schemas", async () => {
  const input = { input: { value: 1 } };
  const tree = {
    properties: { input: { type: "object" }, next: { $ref: "#" } },
    additionalProperties: false,
  };
  for (const rule of [{ const: input }, { enum: [input, { value: 2 }] }, tree]) {
    for (const inputSchema of [
      rule,
      { allOf: [rule] },
      { $ref: "#/$defs/order", $defs: { order: rule } },
    ]) {
      const catalog = createHttpCatalog({
        baseUrl: "https://gateway.example",
        fetch: async () =>
          Response.json({
            version: "1",
            tools: [
              {
                name: "orders.revise",
                inputSchema,
                policy: { mode: "write", confirmation: "required", dryRun: true },
              },
            ],
          }),
      });
      const attempts: boolean[] = [];
      const runtime = createRuntime({
        catalog,
        invoker: {
          async invoke(_, data, ctx) {
            attempts.push(ctx.dryRun);
            return { data };
          },
        },
      });
      const mcp = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
      try {
        const schema = (await list(mcp))![0]!.inputSchema;
        const validate = new AjvJsonSchemaValidator().getValidator(schema);
        const data = rule === tree ? { ...input, next: input } : input;
        const invalid = { ...data, next: { _confirm: true } };
        for (const control of [{ _dryRun: true }, { _confirm: true }]) {
          const args = { _input: data, ...control };
          expect(validate(args).valid).toBe(true);
          expect((await call(mcp, "orders_revise", args)).data).toEqual(data);
          for (const bad of [
            { ...args, _input: invalid },
            { ...data, ...control },
          ]) {
            expect(validate(bad).valid).toBe(false);
            expect((await call(mcp, "orders_revise", bad)).error?.subtype).toBe("invalid_argument");
          }
        }
        expect(attempts).toEqual([true, false]);
      } finally {
        await mcp.close();
      }
    }
  }
});

it("write controls remain valid against each closed schema exposed by tools/list", async () => {
  const order = {
    type: "object",
    properties: { orderId: { type: "string" } },
    required: ["orderId"],
    additionalProperties: false,
  };
  const variants = [
    order,
    { $ref: "#/$defs/Order", $defs: { Order: order } },
    { allOf: [order] },
    { anyOf: [order] },
    { oneOf: [order] },
  ];
  for (const [i, inputSchema] of variants.entries()) {
    const catalog = createHttpCatalog({
      baseUrl: "https://gateway.example",
      fetch: async () =>
        Response.json({
          version: "1",
          tools: [
            {
              name: "orders.cancel",
              inputSchema,
              policy: { mode: "write", confirmation: "required" },
            },
          ],
        }),
    });
    const runtime = createRuntime({
      catalog,
      invoker: {
        async invoke(_tool, input) {
          return { data: input };
        },
      },
    });
    const mcp = createHttpMcpHandler({ ...app, runtime });
    try {
      const schema = (await list(mcp))![0]!.inputSchema;
      const validate = new AjvJsonSchemaValidator().getValidator(schema);
      const input = { orderId: "123" };
      const args = i === 0 ? { ...input, _confirm: true } : { input, _confirm: true };
      expect(validate(args).valid).toBe(true);
      expect(
        validate(
          i === 0 ? { orderId: 123, _confirm: true } : { input: { orderId: 123 }, _confirm: true },
        ).valid,
      ).toBe(false);
      expect((await call(mcp, "orders_cancel", args)).data).toEqual(input);
    } finally {
      await mcp.close();
    }
  }
});

it("recursive unevaluated fields keep controls out of the nested business input", async () => {
  for (const inputSchema of [
    { type: "object", unevaluatedProperties: { $ref: "#" } },
    {
      type: "object",
      properties: { children: { type: "array", unevaluatedItems: { $ref: "#" } } },
      additionalProperties: false,
    },
  ]) {
    const tools = defineService({
      operations: [
        {
          name: "tree",
          inputSchema,
          policy: { mode: "write", confirmation: "required", dryRun: true },
        },
      ],
      invoke: () => ({ data: null }),
    });
    const mcp = createHttpMcpHandler({ ...app, runtime: createRuntime({ tools }), mode: "direct" });
    try {
      const published = (await list(mcp))![0]!.inputSchema;
      const valid = new Ajv2020({ strict: false }).compile(published);
      const obj = inputSchema.properties
        ? { children: [{ _confirm: true }] }
        : { nested: { _confirm: true } };
      expect(valid({ input: obj, _dryRun: true })).toBe(false);
      expect(valid({ input: {}, _dryRun: true })).toBe(true);
      expect((await call(mcp, "tree", { input: obj, _dryRun: true })).error?.subtype).toBe(
        "invalid_argument",
      );
    } finally {
      await mcp.close();
    }
  }
});
