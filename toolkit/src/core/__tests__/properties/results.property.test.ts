import { expect, it } from "bun:test";
import {
  AuthenticationError,
  createRuntime,
  createMemoryStore,
  createFileStore,
  defineTool,
  runIdempotent,
  serializeError,
  type InvocationRecord,
  type ToolOutput,
} from "../../index.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forAll } from "../pbt.js";

it("every provider failure returns a typed error and exactly one failed audit record", async () => {
  for (const mode of ["read", "write"] as const) {
    for (const kind of ["plain", "getter", "bigint", "null-prototype", "unprintable"]) {
      const events: string[] = [];
      const audit: InvocationRecord[] = [];
      const expired = new AuthenticationError({
        code: 401,
        subtype: "expired",
        message: "expired",
        details: { field: kind === "bigint" ? 42n : 123 },
      });
      if (kind === "getter")
        Object.defineProperty(expired, "details", {
          get() {
            throw new Error("unreadable metadata");
          },
        });
      const fault =
        kind === "null-prototype"
          ? Object.create(null)
          : kind === "unprintable"
            ? { toString: [] }
            : expired;
      const runtime = createRuntime({
        tools: [
          defineTool({
            name: "fail",
            policy: { mode },
            run() {
              throw fault;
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
              audit.push(record);
            },
          },
        ],
      });
      const result = await runtime.invoke({ tool: "fail" });
      if (result.ok) throw Error("unexpected success");
      const subtype = fault === expired ? "expired" : "unknown";
      expect(events).toEqual([subtype]);
      expect(audit).toMatchObject([{ ok: false, error: { subtype } }]);
      expect(serializeError(result.error)).toMatchObject({
        type: fault === expired ? "authentication" : "internal",
        subtype,
        ...(mode === "write" && fault === expired ? { retryable: false } : {}),
      });
      expect(serializeError(result.error).details).toEqual(
        kind === "plain" ? { field: 123 } : undefined,
      );
    }
  }
});

it("a snapshot reads enumerable fields once per occurrence for ordinary and special names", async () => {
  await forAll({ seed: 1401, runs: 40 }, async (rng, i) => {
    const key = ["toJSON", "label", "__proto__", "constructor"][i % 4]!;
    let reads = 0;
    const shared = Object.defineProperty({}, key, {
      enumerable: true,
      get() {
        return ++reads;
      },
    });
    const data = Array(rng.int(1, 6)).fill(shared);
    const runtime = createRuntime({
      tools: [defineTool({ name: "snapshot", run: () => ({ data }) })],
    });
    const result = await runtime.invoke({ tool: "snapshot" });
    expect(reads).toBe(data.length);
    expect(result).toEqual({
      ok: true,
      tool: "snapshot",
      data: data.map((_, i) => ({ [key]: i + 1 })),
    });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });
});

it("a committed receipt replays the same JSON snapshot in memory and after file reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-replay-"));
  try {
    for (const backend of ["file", "memory"]) {
      const memory = createMemoryStore();
      const store = () => (backend === "file" ? createFileStore({ dir }) : memory);
      for (const kind of ["optional", "date", "shared", "negative-zero"]) {
        let calls = 0;
        const shared = { value: 1 };
        const options = { scope: [backend, kind], key: " key ", fingerprint: "one" };
        const run = () =>
          runIdempotent({ ...options, store: store() }, () => {
            calls++;
            return {
              kind,
              value:
                kind === "optional"
                  ? undefined
                  : kind === "date"
                    ? new Date(0)
                    : kind === "shared"
                      ? [shared, shared]
                      : -0,
            };
          });
        const first = await run();
        const expected = JSON.parse(JSON.stringify(first.data));
        shared.value++;
        const replay = await run();
        expect(first).toStrictEqual({ data: expected, replayed: false });
        expect(replay).toStrictEqual({ data: expected, replayed: true });
        expect(calls).toBe(1);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("a failed JSON snapshot never stores a successful receipt", async () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const invalid: ToolOutput["data"][] = [{ n: NaN }, [1n], cyclic, [undefined], { fn() {} }];
  for (const value of invalid) {
    const options = {
      store: createMemoryStore(),
      scope: ["write"],
      key: "key",
      fingerprint: "value",
    };
    await expect(runIdempotent(options, () => value)).rejects.toMatchObject({
      subtype: "contract_violation",
      retryable: false,
    });
    expect(await runIdempotent(options, () => ({ ok: true }))).toEqual({
      data: { ok: true },
      replayed: false,
    });
  }
});

it("every scope component is a nonblank string, including sparse positions", async () => {
  let effects = 0;
  for (const index of [0, 1, 2])
    for (const bad of ["", " ", undefined]) {
      const scope = ["tenant", "account", "operation"];
      if (bad === undefined) delete scope[index];
      else scope[index] = bad;
      await expect(
        runIdempotent({ store: createMemoryStore(), scope, key: "k", fingerprint: "one" }, () => ({
          n: ++effects,
        })),
      ).rejects.toMatchObject({ subtype: "invalid_argument" });
      expect(effects).toBe(0);
    }
});

it("gateway envelopes enforce the runtime metadata contract while REST preserves the raw object", async () => {
  for (const meta of [null, false, 1, "str", [], {}, { count: 1 }])
    for (const rest of [false, true]) {
      const payload = { data: { ok: true }, meta };
      const runtime = createRuntime({
        baseUrl: "https://gw.example",
        fetch: async () => Response.json(payload),
      });
      const result = await runtime.invoke({
        tool: "get",
        descriptor: {
          name: "get",
          source: "remote",
          description: "read",
          policy: { mode: "read" },
          inputSchema: { type: "object" },
          ...(rest ? { http: { method: "GET", path: "/test" } } : {}),
        },
      });
      if (rest) expect(result).toEqual({ ok: true, tool: "get", data: payload });
      else if (meta && typeof meta === "object" && !Array.isArray(meta))
        expect(result).toEqual({
          ok: true,
          tool: "get",
          data: payload.data,
          ...(Object.keys(meta).length ? { meta } : {}),
        });
      else
        expect(result).toMatchObject({
          ok: false,
          error: { subtype: "contract_violation", retryable: false },
        });
    }
});
