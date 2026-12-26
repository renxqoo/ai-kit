import { expect, it } from "bun:test";
import * as z from "zod";
import {
  createHttpCatalog,
  createRuntime,
  defineTool,
  isPlainRecord,
  PolicyError,
  redactSensitive,
  validateToolInput,
  ValidationError,
} from "../../index.js";
import { forAll } from "../pbt.js";

const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";

it("P4 (B5/C2/H5): Redaction never leaks raw secrets to onError, never crashes on arrays, and dryRun respects policy.dryRun", async () => {
  await forAll({ runs: 40, seed: 404 }, async (rng) => {
    const secret = `sec_${rng.string(ALNUM, 8, 16)}`;
    const arr = Array.from({ length: rng.int(0, 5) }, (_, i) => `item_${i}`);
    const obj = { nested: { secret }, items: arr };

    // Safe across array /length, out-of-bounds indices, and valid leaves
    const redacted = redactSensitive(obj, [
      "/nested/secret",
      "/items/length",
      "/items/99",
      "/items/0",
      "/__proto__/polluted",
    ]) as typeof obj;
    expect(redacted.nested.secret).toBe("[REDACTED]");
    expect(obj.nested.secret).toBe(secret);
    expect(redacted.items.length).toBe(arr.length);
    if (arr.length > 0) expect(redacted.items[0]).toBe("[REDACTED]");
  });

  // ValidationError still delivers redacted input to plugin.onError
  let seenInOnError: unknown;
  const writeNoDryRun = defineTool({
    name: "vault.save",
    description: "Save secret",
    input: z.object({ id: z.string().min(5), apiKey: z.string() }),
    policy: { mode: "write", dryRun: false, sensitiveFields: ["/apiKey"] },
    async run() {
      return { data: { saved: true } };
    },
  });
  const rt = createRuntime({
    tools: [writeNoDryRun],
    plugins: [
      {
        name: "audit",
        onError(_err, ev) {
          seenInOnError = ev.redactedInput;
        },
      },
    ],
  });
  const invalid = await rt.invoke({
    tool: "vault.save",
    input: { id: "x", apiKey: "SUPER_SECRET" },
  });
  expect(invalid.ok).toBe(false);
  expect((seenInOnError as { apiKey?: string })?.apiKey).toBe("[REDACTED]");

  // dryRun: true rejected when policy.dryRun !== true
  const rejectedDry = await rt.invoke({
    tool: "vault.save",
    input: { id: "valid_id", apiKey: "SUPER_SECRET" },
    dryRun: true,
  });
  expect(rejectedDry.ok).toBe(false);
  if (!rejectedDry.ok) {
    expect(rejectedDry.error).toBeInstanceOf(PolicyError);
    expect(rejectedDry.error.subtype).toBe("dry_run_not_supported");
  }
});

it("P6 (B9): object-only input and anyOf validation", async () => {
  for (const bad of [null, "str", 123, true, [1, 2]]) {
    await expect(
      validateToolInput({ properties: { id: { type: "string" } } }, bad),
    ).rejects.toThrow(ValidationError);
  }
  const anyOfSchema = {
    type: "object",
    anyOf: [
      { type: "object", required: ["a"], properties: { a: { type: "string" } } },
      { type: "object", required: ["b"], properties: { b: { type: "number" } } },
    ],
  };
  await expect(validateToolInput(anyOfSchema, {})).rejects.toThrow(ValidationError);
  expect(await validateToolInput(anyOfSchema, { a: "ok" })).toEqual({ a: "ok" });
});

it("P6 (B10): offline tools remain callable without a session", async () => {
  const offlineTool = defineTool({
    name: "local.diag",
    description: "Offline diag",
    requireAuth: false,
    async run() {
      return { data: { offline: true } };
    },
  });
  for (const required of [true, false]) {
    const hybridRt = createRuntime({
      catalog: createHttpCatalog({
        baseUrl: "https://unreachable.example",
        fetch: async () => {
          throw new Error("ECONNREFUSED");
        },
      }),
      tools: [offlineTool],
      auth: {
        mode: "local",
        required,
        async resolve() {
          return null;
        },
      },
    });
    const diagRes = await hybridRt.invoke({ tool: "local.diag" });
    expect(diagRes.ok).toBe(true);
    if (diagRes.ok) expect(diagRes.data).toEqual({ offline: true });
  }
});

it("P13 (R14): schema references, structural equality and shared input objects", async () => {
  await expect(
    validateToolInput(
      {
        $defs: { S: { type: "string" } },
        properties: { x: { $ref: "#/$defs/S", minLength: 5 } },
      },
      { x: "ab" },
    ),
  ).rejects.toThrow(ValidationError);
  await expect(
    validateToolInput(
      { $defs: { Loop: { $ref: "#/$defs/Loop" } }, properties: { x: { $ref: "#/$defs/Loop" } } },
      { x: "anything" },
    ),
  ).rejects.toThrow(ValidationError);
  await expect(
    validateToolInput({ properties: { x: { $ref: "#/$defs/Missing" } } }, { x: 1 }),
  ).rejects.toThrow(ValidationError);

  expect(
    await validateToolInput(
      {
        type: "object",
        properties: { cfg: { enum: [{ a: 1, b: [2, 3] }] }, zero: { const: 0 } },
      },
      { cfg: { b: [2, 3], a: 1 }, zero: -0 },
    ),
  ).toEqual({ cfg: { b: [2, 3], a: 1 }, zero: -0 });

  for (const nonPlain of [new Date(), /re/, new Map(), new Set(), new Uint8Array(2)]) {
    expect(isPlainRecord(nonPlain)).toBe(false);
  }

  const shared = { secret: "s", fn: () => {} };
  const dag = redactSensitive({ a: shared, b: shared }, ["/a/secret"]) as {
    a: { secret: string };
    b: { secret: string; fn: string };
  };
  expect(dag.a.secret).toBe("[REDACTED]");
  expect(dag.b).toEqual({ secret: "s", fn: "[Function]" });
});

it("JSON Pointer masking depends only on selected paths, independent of object sharing", () => {
  for (const extra of [{}, { fn: () => 1 }]) {
    for (let mask = 0; mask < 8; mask++) {
      const shared = { ...extra, "a/b~c": "value" };
      const doc = { rows: [shared, shared], other: shared };
      const pointers = ["/rows/0/a~1b~0c", "/rows/1/a~1b~0c", "/other/a~1b~0c"].filter(
        (_, i) => mask & (1 << i),
      );
      for (const order of [pointers, [...pointers].reverse()]) {
        const result = redactSensitive(doc, order) as typeof doc;
        expect([...result.rows, result.other].map((item) => item["a/b~c"])).toEqual(
          [0, 1, 2].map((i) => (mask & (1 << i) ? "[REDACTED]" : "value")),
        );
        expect(shared["a/b~c"]).toBe("value");
      }
    }
  }
});

it("only actual Zod object schemas register, including objects loaded by a second module instance", async () => {
  const { createRequire } = await import("node:module");
  const other = createRequire(import.meta.url)("zod") as typeof z;
  for (const instance of [z, other]) {
    const tool = defineTool({
      name: "typed",
      input: instance.object({ id: instance.string() }),
      run: (_, input) => ({ data: input }),
    });
    const runtime = createRuntime({ tools: [tool] });
    expect(await runtime.invoke({ tool: "typed", input: { id: "a" } })).toMatchObject({
      ok: true,
      data: { id: "a" },
    });
    expect(await runtime.invoke({ tool: "typed", input: {} })).toMatchObject({
      ok: false,
      error: { subtype: "invalid_argument" },
    });
  }
  for (const input of [
    z.number(),
    {},
    { _zod: { def: { type: "object" } }, safeParseAsync: async () => ({}) },
  ]) {
    expect(() =>
      defineTool({
        name: "typed",
        input: input as unknown as z.ZodObject,
        run: () => ({ data: null }),
      }),
    ).toThrow(expect.objectContaining({ subtype: "invalid_schema" }));
  }
});
