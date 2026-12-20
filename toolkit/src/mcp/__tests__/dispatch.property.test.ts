import { expect, it, setSystemTime } from "bun:test";
import { createHttpCatalog, createRuntime, defineService, defineTool } from "@myriosx/toolkit/core";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import Ajv2020 from "ajv/dist/2020.js";
import * as z from "zod";
import { forAll } from "../../core/__tests__/pbt.js";
import { createHttpMcpHandler, type HttpMcpController } from "../index.js";

const app = { name: "dispatch", version: "1" };
const endpoint = "http://127.0.0.1/mcp";

function post(
  mcp: HttpMcpController,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
  id = 1,
) {
  return mcp.fetch(
    new Request(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
  );
}

async function call(mcp: HttpMcpController, name: string, args: Record<string, unknown> = {}) {
  const response = await post(mcp, "tools/call", { name, arguments: args });
  const { result } = (await response.json()) as {
    result: {
      isError?: boolean;
      structuredContent: {
        data?: unknown;
        error?: { subtype: string };
        meta?: { dryRun?: boolean };
      };
    };
  };
  expect(Boolean(result.isError)).toBe(Boolean(result.structuredContent.error));
  return result.structuredContent;
}

async function list(mcp: HttpMcpController) {
  const response = await post(mcp, "tools/list");
  const { result } = (await response.json()) as {
    result?: { tools: { name: string; inputSchema: Record<string, unknown> }[] };
  };
  return result?.tools;
}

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

it("gateway openWorld is independent of dispatch location in direct and meta discovery", async () => {
  for (const openWorld of [false, true, undefined]) {
    const runtime = createRuntime({
      catalog: createHttpCatalog({
        baseUrl: "https://gateway.example",
        fetch: async () =>
          Response.json({ tools: [{ name: "compute", openWorld, policy: { mode: "read" } }] }),
      }),
    });
    const mcp = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
    const meta = createHttpMcpHandler({ ...app, runtime, mode: "meta" });
    try {
      expect(await list(mcp)).toMatchObject([
        { name: "compute", annotations: { openWorldHint: openWorld ?? true } },
      ]);
      const descriptor = (await call(meta, "describe_tool", { name: "compute" })).data;
      expect(descriptor).toEqual(await runtime.describeTool("compute"));
      expect((descriptor as { openWorld?: boolean }).openWorld).toBe(openWorld);
    } finally {
      await Promise.all([mcp.close(), meta.close()]);
    }
  }
});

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

it("R3b: read tools reject previews without dispatching in every exposure mode", async () => {
  for (const mode of ["direct", "adaptive", "meta"] as const) {
    const calls: string[] = [];
    const runtime = createRuntime({
      catalog: createHttpCatalog({
        baseUrl: "https://gateway.example",
        fetch: async () =>
          Response.json({ tools: [{ name: "docs.read", policy: { mode: "read" } }] }),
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

it("R10: reordering or removing custom tools cannot retarget a published direct name", async () => {
  const names = ["a.b.c", "a.b_c", "a_b.c", "a_b_c", "a_b_c__remote"];
  let order = names;
  const catalog = createHttpCatalog({
    baseUrl: "https://gateway.example",
    ttlMs: 0,
    fetch: async () => Response.json({}),
    parseResponse: () => ({
      version: "v1",
      tools: order.map((name) => ({
        name,
        description: name,
        policy: { mode: "read" },
        inputSchema: {},
        source: "remote",
      })),
    }),
  });
  const runtime = createRuntime({
    catalog,
    invoker: {
      async invoke(tool) {
        return { data: { name: tool.name } };
      },
    },
  });
  const mcp = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
  try {
    const published = (await list(mcp))!.map((t) => t.name);
    expect(new Set(published).size).toBe(names.length);
    for (let mask = 0; mask < 1 << names.length; mask++) {
      order = names.filter((_, i) => mask & (1 << i)).reverse();
      const current = (await list(mcp))!.map((t) => t.name);
      expect(current).toEqual(published.filter((_, i) => mask & (1 << i)).reverse());
      for (const [i, name] of published.entries()) {
        const result = await call(mcp, name);
        if (mask & (1 << i)) expect(result.data).toEqual({ name: names[i] });
        else expect(result.error?.subtype).toBe("tool_not_found");
      }
    }
  } finally {
    await mcp.close();
  }
});

it("offline discovery lists exactly the callable local tools in direct, adaptive and meta mode", async () => {
  await forAll({ seed: 914, runs: 12 }, async (rng, i) => {
    const count = rng.int(1, 5);
    const tools = Array.from({ length: count + 1 }, (_, n) =>
      defineTool({
        name: "op" + n,
        description: "Query",
        requireAuth: n === count,
        run() {
          return { data: { n } };
        },
      }),
    );
    const mode = (["direct", "adaptive", "meta"] as const)[i % 3]!;
    const adaptiveThreshold = rng.int(1, 5);
    const mcp = createHttpMcpHandler({
      ...app,
      mode,
      adaptiveThreshold,
      runtime: createRuntime({ tools, auth: { mode: "local", resolve: async () => null } }),
    });
    try {
      const names = tools.slice(0, count).map((t) => t.descriptor.name);
      const listed = (await list(mcp))?.map((t) => t.name);
      if (mode === "meta" || (mode === "adaptive" && count > adaptiveThreshold)) {
        expect(listed).toEqual(["search_tools", "describe_tool", "invoke_tool"]);
        const data = (await call(mcp, "search_tools")).data as Array<{ name: string }>;
        expect(data.map((t) => t.name)).toEqual(names);
        expect((await call(mcp, "invoke_tool", { name: names[0] })).data).toEqual({ n: 0 });
      } else {
        expect(listed).toEqual(names);
        expect((await call(mcp, names[0]!)).data).toEqual({ n: 0 });
        expect((await call(mcp, "op" + count)).error?.subtype).toBe("unauthenticated");
      }
    } finally {
      await mcp.close();
    }
  });
});

it("B10: all MCP routes preserve offline diagnostic state after catalog errors", async () => {
  for (const status of [401, 502]) {
    for (const mode of ["direct", "adaptive", "meta"] as const) {
      const runtime = createRuntime({
        auth: { mode: "local", resolve: async () => ({ subject: "Alice", token: "" }) },
        catalog: createHttpCatalog({
          baseUrl: "https://gateway.example",
          fetch: async () => new Response(null, { status }),
        }),
        tools: [
          defineTool({
            name: "local.check",
            description: "Check",
            requireAuth: false,
            run: (ctx) => ({ data: { name: ctx.auth?.subject ?? null } }),
          }),
        ],
      });
      const mcp = createHttpMcpHandler({ ...app, runtime, mode, adaptiveThreshold: 0 });
      try {
        const result =
          mode === "direct"
            ? await call(mcp, "local_check")
            : await call(mcp, "invoke_tool", { name: "local.check" });
        expect(result.data).toEqual({ name: status === 401 ? null : "Alice" });
      } finally {
        await mcp.close();
      }
    }
  }
});

it("direct misses do at most one authoritative lookup with cold or warm cache", async () => {
  await forAll({ seed: 915, runs: 10 }, async (rng, i) => {
    let lookups = 0;
    const catalog = createHttpCatalog({
      baseUrl: "https://gateway.example",
      fetch: async () => Response.json({ version: String(++lookups), tools: [] }),
    });
    const mcp = createHttpMcpHandler({
      ...app,
      mode: "direct",
      runtime: createRuntime({ catalog }),
    });
    try {
      if (i % 2) await list(mcp);
      const before = lookups;
      const missed = await call(mcp, "missing_" + rng.string("abc", 1, 8));
      expect(missed.error?.subtype).toBe("tool_not_found");
      expect(lookups - before).toBe(1);
    } finally {
      await mcp.close();
    }
  });
});

it("subject notification refreshes every scope of that subject and preserves other subjects", async () => {
  await forAll({ seed: 916, runs: 10 }, async (rng) => {
    let version = "v1";
    const catalog = createHttpCatalog({
      baseUrl: "https://gateway.example",
      fetch: async () => Response.json({ version, tools: [] }),
    });
    const mcp = createHttpMcpHandler({ ...app, runtime: createRuntime({ catalog }) });
    const identities = Array.from({ length: rng.int(2, 7) }, (_, i) => ({
      subject: "alice",
      token: "t",
      scopes: ["scope" + i],
    }));
    const other = { subject: "bob", token: "t", scopes: ["scope0"] };
    try {
      for (const id of [...identities, other]) expect((await catalog.list(id)).version).toBe("v1");
      version = "v2";
      await mcp.notifyToolsChanged(rng.pick(identities));
      for (const id of identities) expect((await catalog.list(id)).version).toBe("v2");
      expect((await catalog.list(other)).version).toBe("v1");
    } finally {
      await mcp.close();
    }
  });
});

for (const enableJsonResponse of [true, false]) {
  it(`busy sessions outlive their idle TTL until the final ${enableJsonResponse ? "JSON" : "SSE"} response`, async () => {
    const init = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: app };
    await forAll({ runs: 4, seed: 917 }, async (rng) => {
      const ttl = rng.int(500, 5000);
      const gate = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const slow = defineTool({
        name: "slow",
        description: "Slow tool",
        async run() {
          started.resolve();
          await gate.promise;
          return { data: { finished: true } };
        },
      });
      const mcp = createHttpMcpHandler({
        ...app,
        runtime: createRuntime({ tools: [slow] }),
        stateful: true,
        maxSessions: 1,
        sessionIdleTtlMs: ttl,
        enableJsonResponse,
      });
      try {
        const first = await post(mcp, "initialize", init);
        await first.text();
        const sid = first.headers.get("mcp-session-id")!;
        const reply = post(mcp, "tools/call", { name: "slow" }, sid, 2).then((r) => r.text());
        await started.promise;
        // Force a sweep via capacity while another call on this same session has already completed.
        await (await post(mcp, "tools/list", {}, sid, 3)).text();
        setSystemTime(Date.now() + 2 * ttl);
        expect((await post(mcp, "initialize", init)).status).toBe(503);
        expect((await post(mcp, "tools/list", {}, sid, 4)).status).toBe(200);
        setSystemTime(Date.now() + 2 * ttl);
        gate.resolve();
        expect(await reply).toContain('"finished":true');
        expect((await post(mcp, "initialize", init)).status).toBe(503);
        const idle = await mcp.fetch(
          new Request(endpoint, {
            headers: { accept: "text/event-stream", "mcp-session-id": sid },
          }),
        );
        expect(idle.status).toBe(200);
        setSystemTime(Date.now() + 2 * ttl);
        expect((await post(mcp, "initialize", init)).status).toBe(200);
        await idle.body?.cancel();
      } finally {
        gate.resolve();
        setSystemTime();
        await mcp.close();
      }
    });
  });
}

it("B12: every canonical business name that resembles a meta tool round-trips in direct mode", async () => {
  const reserved = ["search.tools", "describe.tool", "invoke.tool"];
  for (let mask = 1; mask < 1 << reserved.length; mask++) {
    const names = reserved.filter((_, index) => mask & (1 << index));
    const tools = names.map((name) =>
      defineTool({
        name,
        description: "Business operation",
        run: () => ({ data: { name } }),
      }),
    );
    for (const mode of ["direct", "adaptive"] as const) {
      const mcp = createHttpMcpHandler({
        ...app,
        mode,
        adaptiveThreshold: tools.length,
        runtime: createRuntime({ tools }),
      });
      try {
        const publicNames = (await list(mcp))!.map((t) => t.name);
        expect(publicNames).toEqual(names.map((name) => name.replace(".", "_")));
        for (const [i, name] of publicNames.entries()) {
          expect((await call(mcp, name)).data).toEqual({ name: names[i] });
        }
      } finally {
        await mcp.close();
      }
    }
  }
});

it("M1: concurrent initialize bursts only consume available slots and DELETE frees exactly one", async () => {
  const init = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: app };
  await forAll({ seed: 918, runs: 10 }, async (rng) => {
    const cap = rng.int(1, 5);
    const mcp = createHttpMcpHandler({
      ...app,
      runtime: createRuntime(),
      stateful: true,
      maxSessions: cap,
      enableJsonResponse: true,
    });
    try {
      const responses = await Promise.all(
        Array.from({ length: cap + rng.int(1, 4) }, () => post(mcp, "initialize", init)),
      );
      const sessions = responses.filter((r) => r.ok).map((r) => r.headers.get("mcp-session-id")!);
      expect(sessions.length).toBe(cap);
      expect(new Set(sessions).size).toBe(cap);
      expect(responses.filter((r) => r.status === 503).length).toBe(responses.length - cap);
      const removed = await mcp.fetch(
        new Request(endpoint, {
          method: "DELETE",
          headers: { "mcp-session-id": rng.pick(sessions) },
        }),
      );
      expect(removed.ok).toBe(true);
      expect((await post(mcp, "initialize", init)).status).toBe(200);
      expect((await post(mcp, "initialize", init)).status).toBe(503);
    } finally {
      await mcp.close();
    }
  });
});

it("adaptive meta calls use one snapshot for mode, descriptor and invocation version", async () => {
  for (const method of ["describe_tool", "invoke_tool", "search_tools"]) {
    for (const state of ["cold", "hit", "new", "absent", "cached-absent", "refresh"] as const) {
      if (state === "refresh" && method === "invoke_tool") continue;
      if (method === "search_tools" && state.includes("absent")) continue;
      let lookups = 0;
      const catalog = createHttpCatalog({
        baseUrl: "https://gateway.example",
        ttlMs: state === "cold" || state === "absent" ? 0 : 60_000,
        fetch: async () => {
          const version = "v" + ++lookups;
          const tools = [{ name: "always", description: version, policy: { mode: "read" } }];
          if (!state.includes("absent") && !(state === "new" && lookups === 1)) {
            tools.push({ name: "test", description: version, policy: { mode: "read" } });
          }
          return Response.json({ version, tools });
        },
      });
      const mcp = createHttpMcpHandler({
        ...app,
        adaptiveThreshold: 0,
        runtime: createRuntime({
          catalog,
          invoker: {
            async invoke(tool, _input, ctx) {
              return { data: { description: tool.description, version: ctx.catalogVersion } };
            },
          },
        }),
      });
      try {
        const warm = state !== "cold" && state !== "absent";
        if (warm) await list(mcp);
        const before = lookups;
        const args = method === "search_tools" ? { query: "test" } : { name: "test" };
        const res = await call(mcp, method, {
          ...args,
          ...(state === "refresh" ? { refresh: true } : {}),
        });
        const cached = state === "hit" || (state === "new" && method === "search_tools");
        expect(lookups - before).toBe(cached ? 0 : 1);
        const version = warm && !cached ? "v2" : "v1";
        if (state.includes("absent")) expect(res.error?.subtype).toBe("tool_not_found");
        else if (method === "search_tools") {
          expect(res.data).toEqual(
            state === "new" ? [] : [{ name: "test", description: version, mode: "read" }],
          );
        } else if (method === "describe_tool") {
          expect(res.data).toMatchObject({
            name: "test",
            description: version,
            policy: { mode: "read" },
          });
        } else {
          expect(res.data).toEqual({ description: version, version });
        }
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

it("switching to meta on a forced refresh never refreshes a custom provider twice", async () => {
  for (const method of ["search_tools", "describe_tool", "invoke_tool"]) {
    const reads: boolean[] = [];
    const runtime = createRuntime({
      catalog: {
        async list(_auth, opts) {
          reads.push(!!opts?.refresh);
          return {
            version: "1",
            fetchedAt: Date.now(),
            tools: opts?.refresh
              ? [
                  defineTool({ name: "item", description: "Item", run: () => ({ data: null }) })
                    .descriptor,
                ]
              : [],
          };
        },
        async get() {
          return null;
        },
        async search() {
          return [];
        },
      },
    });
    const mcp = createHttpMcpHandler({ ...app, adaptiveThreshold: 0, runtime });
    try {
      const res = await call(
        mcp,
        method,
        method === "search_tools" ? { refresh: true } : { name: "missing" },
      );
      if (method === "search_tools") expect(res.data).toHaveLength(1);
      else expect(res.error?.subtype).toBe("tool_not_found");
      expect(reads).toEqual([false, true]);
    } finally {
      await mcp.close();
    }
  }
});

it("verbose meta search returns precisely the matching descriptors in one call", async () => {
  const tools = ["orders.list", "orders.count", "docs.get"].map((name) =>
    defineTool({
      name,
      description: name,
      examples: [{ id: "1" }],
      input: z.object({ id: z.string() }),
      run: (_, data) => ({ data }),
    }),
  );
  const mcp = createHttpMcpHandler({ ...app, runtime: createRuntime({ tools }), mode: "meta" });
  try {
    const search = (await list(mcp))?.find((t) => t.name === "search_tools");
    expect(search?.inputSchema).toMatchObject({ properties: { verbose: { type: "boolean" } } });
    for (const group of ["orders", "docs", "missing"]) {
      const expected = tools.filter((t) => t.descriptor.group === group).map((t) => t.descriptor);
      expect((await call(mcp, "search_tools", { group, verbose: true })).data).toEqual(expected);
      const summary = (await call(mcp, "search_tools", { group })).data as object[];
      expect(summary).toHaveLength(expected.length);
      for (const item of summary) expect(item).not.toHaveProperty("inputSchema");
    }
    expect((await call(mcp, "search_tools", { verbose: "false" })).error).toBeDefined();
  } finally {
    await mcp.close();
  }
});

it("HTTP MCP direct and meta dispatch preserve service-specific routing, inputs and confirmation", async () => {
  const calls: string[] = [];
  const runtime = createRuntime({
    tools: [
      ...defineService({
        namespace: "inventory",
        operations: [
          {
            name: "sync",
            method: "UpdateV3",
            inputSchema: {
              type: "object",
              properties: { _confirm: { type: "string" } },
              required: ["_confirm"],
              additionalProperties: false,
            },
            policy: { mode: "write", confirmation: "required", dryRun: true },
          },
        ],
        invoke(operation, input, ctx) {
          calls.push(operation.method);
          return { data: { value: input._confirm, channel: ctx.channel } };
        },
      }),
      defineTool({ name: "offline", openWorld: false, run: () => ({ data: null }) }),
    ],
  });
  for (const mode of ["direct", "meta"] as const) {
    calls.length = 0;
    const mcp = createHttpMcpHandler({ ...app, runtime, mode });
    try {
      const input = { _confirm: "business" };
      const run = (confirm: boolean, preview: boolean) =>
        mode === "direct"
          ? call(mcp, "inventory_sync", { input, _confirm: confirm, _dryRun: preview })
          : call(mcp, "invoke_tool", {
              name: "inventory.sync",
              input,
              confirmed: confirm,
              dryRun: preview,
            });
      const published =
        mode === "direct"
          ? await list(mcp)
          : (await call(mcp, "search_tools", { verbose: true })).data;
      expect(JSON.stringify(published)).not.toContain("UpdateV3");
      if (mode === "direct")
        expect(published).toMatchObject([
          { name: "inventory_sync", annotations: { openWorldHint: true } },
          { name: "offline", annotations: { openWorldHint: false } },
        ]);
      expect(await run(false, false)).toMatchObject({ error: { subtype: "high_risk_write" } });
      expect(await run(false, true)).toMatchObject({ data: { preview: input } });
      expect(calls).toEqual([]);
      expect(await run(true, false)).toMatchObject({
        data: { value: "business", channel: "mcp-http" },
      });
      expect(calls).toEqual(["UpdateV3"]);
    } finally {
      await mcp.close();
    }
  }
});

it("direct and meta calls reject malformed gateway policies before dispatch", async () => {
  let commits = 0;
  const runtime = createRuntime({
    catalog: createHttpCatalog({
      baseUrl: "https://gateway.example",
      fetch: async () =>
        Response.json({
          tools: [{ name: "save", policy: { mode: "writ", confirmation: "required" } }],
        }),
    }),
    invoker: {
      async invoke() {
        commits++;
        return { data: null };
      },
    },
  });
  for (const mode of ["direct", "meta"] as const) {
    const mcp = createHttpMcpHandler({ ...app, runtime, mode });
    try {
      expect(await list(mcp)).toBeUndefined();
      const result =
        mode === "direct"
          ? await call(mcp, "save")
          : await call(mcp, "invoke_tool", { name: "save" });
      expect(result.error?.subtype).toBe("invalid_catalog_response");
    } finally {
      await mcp.close();
    }
  }
  expect(commits).toBe(0);
});
