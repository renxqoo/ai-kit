import { expect, it } from "bun:test";
import {
  ApiError,
  createRuntime,
  defineTool,
  serializeError,
  type InvocationRecord,
  type ToolOutput,
} from "../index.js";

it("unserializable diagnostics cannot replace the primary error or change its retry policy", async () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const failure = {
    subtype: "missing",
    code: 404,
    message: "Not found",
    hint: "Check the ID",
    retryable: false,
  };
  for (const details of [
    cycle,
    { id: 42n },
    {
      toJSON() {
        throw Error("private");
      },
    },
  ]) {
    const error = new ApiError({ ...failure, details });
    const runtime = createRuntime({
      tools: [
        defineTool({
          name: "find",
          run() {
            throw error;
          },
        }),
      ],
    });
    const result = await runtime.invoke({ tool: "find" });
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      tool: "find",
      ok: false,
      error: { type: "api", ...failure },
    });
    expect(error.details).toBe(details);
  }
  const details = { taskId: "original" };
  const serialized = serializeError(new ApiError({ ...failure, details }));
  details.taskId = "later";
  expect(serialized.details).toEqual({ taskId: "original" });
});

it("diagnostics that point back to their own error do not recurse through toJSON", () => {
  const details: Record<string, unknown> = {};
  const error = new ApiError({ subtype: "missing", message: "Not found", details });
  details.primary = error;
  expect(serializeError(error).details).toBeUndefined();
  delete details.primary;
  details.id = "123";
  expect(JSON.parse(JSON.stringify(error)).details).toEqual({ id: "123" });
});

it("invalid JSON output fails a completed write once, before success is reported or audited", async () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const broken = {
    toJSON() {
      throw new Error("private provider details");
    },
  };
  const outputs: ToolOutput[] = [
    { data: { rows: [{ id: 123n }] } },
    { data: cycle },
    { data: null, meta: { extra: [123n] } },
    { data: [], meta: cycle },
    { data: { nested: broken } },
    { data: { toJSON: () => "scalar" } },
    { data: {}, meta: { toJSON: () => [] } },
    { data: { amount: NaN } },
    { data: [Infinity] },
    { data: [undefined] },
    { data: { field: () => 1 } },
    { data: { field: Symbol("private") } },
    { data: { field: new Map() } },
  ];
  for (const output of outputs) {
    const events: string[] = [];
    const records: InvocationRecord[] = [];
    const runtime = createRuntime({
      tools: [
        defineTool({
          name: "submit",
          policy: { mode: "write", idempotency: "required", retryOn401: true },
          run() {
            events.push("write");
            return output;
          },
        }),
      ],
      plugins: [
        {
          name: "audit",
          onError(error) {
            events.push(error.subtype);
          },
          onSettled(record) {
            events.push("settled");
            records.push(record);
          },
        },
      ],
    });
    const result = await runtime.invoke({ tool: "submit", idempotencyKey: "key" });
    expect(result).toMatchObject({
      ok: false,
      error: { category: "internal", subtype: "contract_violation", retryable: false },
    });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(events).toEqual(["write", "contract_violation", "settled"]);
    expect(records).toMatchObject([
      { ok: false, error: { category: "internal", subtype: "contract_violation" } },
    ]);
  }
});

it("the final plugin output determines whether the result is serializable", async () => {
  const runtime = createRuntime({
    tools: [defineTool({ name: "list", run: () => ({ data: { id: 123n } }) })],
    plugins: [
      {
        name: "format",
        afterInvoke(_, event) {
          return event.traceId === "valid"
            ? { data: { id: "123" } }
            : { data: null, meta: { count: 1, extra: 123n } };
        },
      },
    ],
  });
  expect(await runtime.invoke({ tool: "list", traceId: "valid" })).toMatchObject({
    ok: true,
    data: { id: "123" },
  });
  expect(await runtime.invoke({ tool: "list", traceId: "invalid" })).toMatchObject({
    ok: false,
    error: { subtype: "contract_violation" },
  });
});

it("all consumers see a stable JSON snapshot, including shared references and optional fields", async () => {
  const shared = { name: "one", optional: undefined };
  let reads = 0;
  const runtime = createRuntime({
    tools: [
      defineTool({
        name: "list",
        run: () => ({
          data: [shared, shared, null],
          meta: { count: 3, page: { toJSON: () => ++reads } },
        }),
      }),
    ],
    plugins: [
      {
        name: "observer",
        onSettled() {
          shared.name = "changed";
        },
      },
    ],
  });
  const result = await runtime.invoke({ tool: "list" });
  expect(result).toStrictEqual({
    ok: true,
    tool: "list",
    data: [{ name: "one" }, { name: "one" }, null],
    meta: { count: 3, page: 1 },
  });
  expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result);
  expect(reads).toBe(1);
});

it("materializes JSON properties once, including toJSON keys, signed zero and own __proto__ data", async () => {
  const keys: string[] = [];
  const shared = {
    toJSON(key: string) {
      keys.push(key);
      return { n: -0 };
    },
  };
  const data = {
    ["__proto__"]: { custom: true },
    scalar: shared,
    list: [shared],
    date: new Date(0),
    skip: undefined,
  };
  const runtime = createRuntime({ tools: [defineTool({ name: "probe", run: () => ({ data }) })] });
  const result = await runtime.invoke({ tool: "probe" });
  if (!result.ok) throw result.error;
  expect(keys).toEqual(["scalar", "0"]);
  expect(Object.getPrototypeOf(result.data!)).toBe(Object.prototype);
  expect(Object.hasOwn(result.data!, "__proto__")).toBe(true);
  expect(result.data).toStrictEqual({
    ["__proto__"]: { custom: true },
    scalar: { n: 0 },
    list: [{ n: 0 }],
    date: "1970-01-01T00:00:00.000Z",
  });
});
