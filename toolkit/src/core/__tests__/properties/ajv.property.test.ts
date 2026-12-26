import { expect, it } from "bun:test";
import { z } from "zod";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  createRuntime,
  fromOpenAPI,
  defineService,
  defineTool,
  validateToolInput,
  matchesJsonSchema,
  type JsonSchema,
} from "../../index.js";
import { forAll } from "../pbt.js";

const baseUrl = "https://example.test";
const schema = {
  type: "object",
  additionalProperties: false,
  required: ["ids", "quantity"],
  properties: {
    ids: { type: "array", items: { type: "integer" }, uniqueItems: true },
    quantity: { type: "integer", multipleOf: 5 },
  },
};
function batch(input: JsonSchema) {
  return fromOpenAPI({
    baseUrl,
    include: ["batch"],
    spec: {
      openapi: "3.1.0",
      paths: {
        "/batch": {
          post: {
            operationId: "batch",
            requestBody: { required: true, content: { "application/json": { schema: input } } },
          },
        },
      },
    },
  });
}
it("published constraints agree with preview and commit, with no backend request on failure", async () => {
  const tools = batch(schema);
  const published = new Ajv2020({ strict: false }).compile(tools[0]!.descriptor.inputSchema);
  const calls: unknown[] = [];
  const runtime = createRuntime({
    tools,
    fetch: async (_, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({});
    },
  });
  await forAll({ runs: 80, seed: 9021 }, async (rng, i) => {
    const ids = [1, i % 2 ? 2 : 1],
      quantity = rng.int(-20, 20) * 5 + (i % 3 ? 0 : 2);
    const input = { ids, quantity };
    const valid = ids[0] !== ids[1] && quantity % 5 === 0;
    expect(published(input)).toBe(valid);
    for (const dryRun of [true, false]) {
      const result = await runtime.invoke({ tool: "batch", input, dryRun, confirmed: true });
      if (!valid)
        expect(result).toMatchObject({
          ok: false,
          error: {
            subtype: "invalid_argument",
            details: { param: ids[0] === ids[1] ? "ids" : "quantity" },
          },
        });
      else expect(result.ok).toBe(true);
      expect(calls.splice(0)).toEqual(!dryRun && valid ? [input] : []);
    }
  });
});
it("registration rejects invalid, unknown and unsupported schemas before discovery", () => {
  for (const field of [
    { multiplOf: 5 },
    { multipleOf: 0 },
    { format: "made-up" },
    { pattern: "[" },
    { $ref: "#/missing" },
    { $ref: "#/properties/key" },
    { $async: true },
    { $dynamicRef: "#thing" },
  ]) {
    const inputSchema = { type: "object", properties: { key: field } };
    expect(() =>
      defineService({
        operations: [{ name: "check", inputSchema, policy: { mode: "read" } }],
        invoke: () => ({ data: null }),
      }),
    ).toThrow(expect.objectContaining({ subtype: "invalid_schema" }));
  }
  expect(() => batch({ type: "object", properties: { ids: { uniqueItem: true } } })).toThrow();
});
it("CLI subschemas and SDK values use the same root for references, contains, unevaluatedProperties, and formats", async () => {
  const item = {
    type: "object",
    allOf: [{ properties: { id: { type: "integer", multipleOf: 3 } } }],
    required: ["id"],
    unevaluatedProperties: false,
  };
  const field = {
    type: "array",
    items: { $ref: "#/$defs/entry" },
    uniqueItems: true,
    contains: { properties: { id: { minimum: 3 } } },
    minContains: 1,
    maxContains: 2,
  };
  const root = {
    $defs: { entry: item },
    properties: { items: field, email: { type: "string", format: "email" } },
  };
  const validator = new Ajv2020({ strict: false, validateFormats: false }).compile(root);
  for (const items of [
    [],
    [{ id: 3 }],
    [{ id: 3 }, { id: 3 }],
    [{ id: 2 }],
    [{ id: 6, extra: false }],
    [{ id: 0 }],
    [{ id: 3 }, { id: 6 }, { id: 9 }],
  ]) {
    const allowed = validator({ items });
    expect(matchesJsonSchema(root, field, items)).toBe(allowed);
    const result = await validateToolInput(root, { items }).then(
      () => true,
      () => false,
    );
    expect(result).toBe(allowed);
  }
  await expect(validateToolInput(root, { email: "invalid" })).rejects.toMatchObject({
    subtype: "invalid_argument",
  });
});

it("registration checks unused definitions and CLI candidates without reserving ordinary property names", async () => {
  for (const inputSchema of [
    { $defs: { unused: { unsupportedRule: true } } },
    { then: { unsupportedRule: true } },
    { properties: { n: { $id: "https://example.test/field", type: ["integer", "string"] } } },
    { properties: { n: { multipleOf: () => true } } },
  ])
    expect(() =>
      defineService({
        operations: [{ name: "check", inputSchema, policy: { mode: "read" } }],
        invoke: () => ({ data: null }),
      }),
    ).toThrow();
  const field = { type: "integer" };
  const root = { $id: "https://example.test/input", properties: { aiKitLocalFile: field } };
  expect(matchesJsonSchema(root, field, 3)).toBe(true);
  expect(await validateToolInput(root, { aiKitLocalFile: 3 })).toEqual({ aiKitLocalFile: 3 });
  field.type = "string";
  await expect(validateToolInput(root, { aiKitLocalFile: 3 })).rejects.toMatchObject({
    subtype: "invalid_argument",
  });
});

it("decimal multiples use exact decimal steps for both Zod and JSON Schema writes", async () => {
  for (const step of [0.01, 0.05, 1e-7, 2.5]) {
    const seen: number[] = [];
    const run = (_: unknown, { amount }: { amount: number }) => {
      seen.push(amount);
      return { data: { amount } };
    };
    const policy = { mode: "write", dryRun: true } as const;
    const runtime = createRuntime({
      tools: [
        defineTool({
          name: "typed",
          input: z.object({ amount: z.number().multipleOf(step) }),
          policy,
          run,
        }),
        ...defineService({
          operations: [
            {
              name: "plain",
              inputSchema: {
                type: "object",
                properties: { amount: { type: "number", multipleOf: step } },
              },
              policy,
            },
          ],
          invoke: (_, input) => run(null, input as { amount: number }),
        }),
      ],
    });
    const scale = step === 1e-7 ? 1e8 : 1000;
    const stride = Math.round(step * scale);
    for (const i of [-29, 0, ...Array.from({ length: 100 }, (_, i) => i + 1)]) {
      for (const offset of [0, 1]) {
        const amount = (i * stride + offset) / scale;
        for (const tool of ["plain", "typed"])
          for (const dryRun of [true, false]) {
            const result = await runtime.invoke({ tool, input: { amount }, dryRun });
            expect(result.ok, tool + " " + amount + " / " + step).toBe(offset === 0);
            expect(seen.splice(0)).toEqual(!dryRun && !offset ? [amount] : []);
          }
      }
    }
  }
  for (const amount of [0.29000000000000004, 0.2899999999999999, 1e-20])
    await expect(
      validateToolInput({ properties: { amount: { multipleOf: 0.01 } } }, { amount }),
    ).rejects.toMatchObject({ subtype: "invalid_argument" });
});

it("Zod string formats with generated patterns retain their own validation across registration and dispatch", async () => {
  const cases = [
    [z.iso.duration(), ["PT1.5S", "P1D", "PT1.2", "duration"]],
    [z.cuid2(), ["abc123", "bad space", "UPPER"]],
    [z.base64(), ["YQ==", "AQID", "!", "broken-"]],
    [z.ulid(), ["01ARZ3NDEKTSV4RRFFQ69G5FAV", "!"]],
  ] as const;
  for (const [schema, values] of cases) {
    const tool = defineTool({
      name: "check",
      input: z.object({ value: schema }),
      run: (_, input) => ({ data: input }),
    });
    const rt = createRuntime({ tools: [tool] });
    for (const value of values)
      expect((await rt.invoke({ tool: "check", input: { value } })).ok, value).toBe(
        schema.safeParse(value).success,
      );
  }
});

it("only explicit Zod numeric coercion accepts a decimal string, with bounds checked before dispatch", async () => {
  for (const coerce of [true, false]) {
    const values: number[] = [];
    const number = coerce ? z.coerce.number() : z.number();
    const tool = defineTool({
      name: "check",
      input: z.object({ id: number.int().min(0).max(42) }),
      run: (_, input) => {
        values.push(input.id);
        return { data: input };
      },
    });
    const rt = createRuntime({ tools: [tool] });
    for (const id of [0, 42, "0", "42", "0001", "42.0", "1e1", "43", "-1", "42.5", "word"]) {
      const valid =
        (coerce || typeof id === "number") &&
        Number.isInteger(Number(id)) &&
        Number(id) >= 0 &&
        Number(id) <= 42;
      expect((await rt.invoke({ tool: "check", input: { id } })).ok, String(id)).toBe(valid);
      expect(values.splice(0)).toEqual(valid ? [Number(id)] : []);
    }
  }
});

it("an explicit schema format remains binding even when metadata also supplies a pattern", async () => {
  for (const value of ["PT2S", "not a duration"]) {
    const tool = defineTool({
      name: "check",
      input: z.strictObject({ value: z.string().meta({ format: "duration", pattern: ".*" }) }),
      run: (_, input) => ({ data: input }),
    });
    expect(
      (await createRuntime({ tools: [tool] }).invoke({ tool: "check", input: { value } })).ok,
    ).toBe(value === "PT2S");
  }
});
