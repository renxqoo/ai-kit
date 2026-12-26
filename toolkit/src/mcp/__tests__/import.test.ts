import { expect, it } from "bun:test";
import { defineTool, createRuntime, defineService } from "../../index.js";
import { createMcpClient, createMcpGateway, fromMCP, serveMcp, type McpClient } from "../index.js";
import { z } from "zod";

it("imports multiple sources, enforces explicit read and write policy, and releases owned clients", async () => {
  let commits = 0;
  const upstream = await serveMcp({
    name: "billing",
    port: 0,
    tools: [
      defineTool({
        name: "orders.get",
        input: z.object({ id: z.string() }),
        run: (ctx, input) => ({ data: { id: input.id, traceId: ctx.traceId } }),
      }),
      defineTool({
        name: "orders.cancel",
        policy: { mode: "write", confirmation: "required" },
        run: () => ({ data: { commits: ++commits } }),
      }),
    ],
  });
  try {
    const tools = await fromMCP([
      {
        name: "first",
        url: upstream.url,
        include: ["orders_get", "orders_cancel"],
        readOnly: ["orders_get"],
        forwardControls: ["orders_cancel"],
      },
      {
        name: "second",
        url: upstream.url,
        include: ["orders_get"],
        aliases: { orders_get: "fetch" },
      },
    ]);
    const runtime = createRuntime({ tools });
    try {
      expect((await runtime.listTools()).tools.map((t) => t.name).sort()).toEqual([
        "first.orders-cancel",
        "first.orders-get",
        "second.fetch",
      ]);
      expect(
        await runtime.invoke({
          tool: "first.orders-get",
          input: { id: "1" },
          traceId: "integration",
        }),
      ).toMatchObject({ ok: true, data: { data: { id: "1", traceId: "integration" } } });
      expect(await runtime.invoke({ tool: "first.orders-get", input: { id: 2 } })).toMatchObject({
        ok: false,
        error: { category: "validation" },
      });
      expect(await runtime.invoke({ tool: "second.fetch", input: { id: "1" } })).toMatchObject({
        ok: false,
        error: { category: "confirmation" },
      });
      expect(await runtime.invoke({ tool: "first.orders-cancel", dryRun: true })).toMatchObject({
        ok: true,
        meta: { dryRun: true },
      });
      expect(commits).toBe(0);
      expect(await runtime.invoke({ tool: "first.orders-cancel", confirmed: true })).toMatchObject({
        ok: true,
      });
      expect(commits).toBe(1);
    } finally {
      await tools.close();
    }
    expect(await runtime.invoke({ tool: "first.orders-get", input: { id: "1" } })).toMatchObject({
      ok: false,
      error: { subtype: "mcp_closed" },
    });
  } finally {
    await upstream.close();
  }
});

it("the live catalog refreshes, rejects stale descriptors and filters both discovery and invocation", async () => {
  const tools = ["alpha", "beta"].map((name) =>
    defineTool({ name, run: () => ({ data: { name } }) }),
  );
  let live = createRuntime({ tools: tools.slice(0, 1) });
  const runtime = createRuntime();
  const upstream = await serveMcp({
    name: "live",
    port: 0,
    runtime: {
      ...runtime,
      listTools: (...args) => live.listTools(...args),
      invoke: (request) => live.invoke(request),
    },
  });
  try {
    const client = await createMcpClient({ url: upstream.url });
    const gateway = await createMcpGateway({
      name: "remote",
      client,
      include: "*",
      readOnly: ["alpha", "beta"],
      allow: (auth) => auth?.subject === "alice",
    });
    try {
      const auth = {
        mode: "bearer" as const,
        async resolve() {
          return { subject: "alice", token: "unused" };
        },
      };
      const rt = createRuntime(gateway);
      const old = (await rt.listTools(auth)).tools[0]!;
      expect((await rt.listTools()).tools).toEqual([]);
      expect(await rt.invoke({ tool: "remote.alpha", descriptor: old })).toMatchObject({
        ok: false,
        error: { category: "authorization" },
      });
      expect(await rt.invoke({ tool: "remote.alpha", auth })).toMatchObject({ ok: true });
      live = createRuntime({ tools: tools.slice(1) });
      expect((await rt.listTools(auth, { refresh: true })).tools.map((t) => t.name)).toEqual([
        "remote.beta",
      ]);
      expect(await rt.invoke({ tool: "remote.alpha", auth, descriptor: old })).toMatchObject({
        ok: false,
      });
      expect(await rt.invoke({ tool: "remote.beta", auth })).toMatchObject({ ok: true });
      await gateway.close();
      expect((await client.listTools()).map((t) => t.name)).toEqual(["beta"]);
      await expect(
        fromMCP({ name: "example", client, include: ["missing"] }),
      ).rejects.toMatchObject({ category: "validation" });
    } finally {
      await gateway.close();
      await client.close();
    }
  } finally {
    await upstream.close();
  }
});

it("ambiguous names fail registration and a borrowed client remains caller owned", async () => {
  const server = await serveMcp({
    name: "source",
    port: 0,
    tools: ["a.b", "a-b"].map((name) => defineTool({ name, run: () => ({ data: { name } }) })),
  });
  const client = await createMcpClient({ url: server.url });
  try {
    const source = { name: "demo", client, include: "*" as const };
    await expect(fromMCP(source)).rejects.toMatchObject({ category: "validation" });
    await expect(fromMCP([source, source])).rejects.toMatchObject({ category: "validation" });
    // @ts-expect-error JavaScript callers also need a runtime guard for identity-aware discovery.
    await expect(fromMCP({ ...source, allow: () => false })).rejects.toMatchObject({
      category: "validation",
    });
    const tools = await fromMCP({ ...source, aliases: { a_b: "first" }, readOnly: ["a_b"] });
    const runtime = createRuntime({ tools });
    await tools.close();
    expect(await runtime.invoke({ tool: "demo.first" })).toMatchObject({
      ok: false,
      error: { subtype: "mcp_closed" },
    });
    expect(await client.listTools()).toHaveLength(2);
  } finally {
    await client.close();
    await server.close();
  }
});

it("direct write schemas survive static and live import with local pointers and literal data intact", async () => {
  const literal = { $ref: "#/literal" };
  const writes: unknown[] = [];
  const tools = defineService({
    operations: [0, 1, 2].map((depth) => ({
      name: "save" + depth,
      policy: { mode: "write" as const, confirmation: "required" as const },
      inputSchema: {
        type: "object",
        maxProperties: 4,
        ...(depth === 2 ? { $id: "https://schema.example/order" } : {}),
        $defs: { label: { type: "string", minLength: 1 } },
        properties: {
          ...Object.fromEntries(
            Array.from({ length: depth }, (_, n) => ["_".repeat(n) + "input", { type: "string" }]),
          ),
          title: { $ref: "#/$defs/label" },
          child: { $ref: "#" },
          tag: { const: literal },
        },
        required: ["title"],
        additionalProperties: false,
      },
    })),
    invoke(_, input) {
      writes.push(input);
      return { data: input };
    },
  });
  const server = await serveMcp({ name: "source", mode: "direct", port: 0, tools });
  try {
    const source = {
      name: "orders",
      url: server.url,
      include: "*" as const,
      forwardControls: tools.map((t) => t.descriptor.name),
    };
    for (const live of [false, true]) {
      const imported = live ? await createMcpGateway(source) : await fromMCP(source);
      try {
        const runtime = createRuntime(Array.isArray(imported) ? { tools: imported } : imported);
        expect((await runtime.listTools()).tools).toHaveLength(3);
        for (const depth of [0, 1, 2])
          for (const title of ["Ada", "", 3]) {
            const value = { title: "Original", child: { title, tag: literal } };
            const input = { ["_".repeat(depth) + "input"]: value };
            const req = { tool: "orders.save" + depth, input };
            const valid = title === "Ada";
            expect((await runtime.invoke({ ...req, dryRun: true })).ok).toBe(valid);
            expect(writes).toEqual([]);
            expect((await runtime.invoke({ ...req, confirmed: true })).ok).toBe(valid);
            expect(writes.splice(0)).toEqual(valid ? [value] : []);
          }
      } finally {
        await imported.close();
      }
    }
  } finally {
    await server.close();
  }
});

it("notifications never empty a snapshot between upstream selection and consumption", async () => {
  const upstream = await serveMcp({
    name: "up",
    port: 0,
    tools: [defineTool({ name: "ping", run: () => ({ data: null }) })],
  });
  const real = await createMcpClient({ url: upstream.url });
  try {
    for (const live of [true, false])
      for (let offset = 0; offset <= 9; offset++) {
        let changed = () => {},
          reads = 0;
        const client: typeof real = {
          ...real,
          onToolsChanged(listener) {
            changed = listener;
            return () => {};
          },
          async listTools() {
            function release(remaining: number) {
              if (remaining) queueMicrotask(() => release(remaining - 1));
              else changed();
            }
            if (!reads++) release(offset);
            return [{ name: "ping", inputSchema: { type: "object" } }];
          },
        };
        const source = { name: "up", client, include: ["ping"] };
        if (live) {
          const gateway = await createMcpGateway(source);
          try {
            expect(
              (await gateway.catalog.list(null)).tools.map((t) => t.name),
              String(offset),
            ).toEqual(["up.ping"]);
          } finally {
            await gateway.close();
          }
        } else {
          const tools = await fromMCP(source);
          try {
            expect(
              tools.map((t) => t.descriptor.name),
              String(offset),
            ).toEqual(["up.ping"]);
          } finally {
            await tools.close();
          }
        }
      }
  } finally {
    await real.close();
    await upstream.close();
  }
});

it("static and live MCP writes forward opted-in controls once and preserve progress and tool failures", async () => {
  const unused = async () => {
    throw new Error("Unexpected MCP request");
  };
  const sent: unknown[] = [];
  let isError = false;
  const client: McpClient = {
    async listTools() {
      return [
        {
          name: "save",
          inputSchema: {
            type: "object",
            properties: { _confirm: { type: "boolean" }, _idempotencyKey: { type: "string" } },
          },
        },
      ];
    },
    async callTool(_, args, options) {
      sent.push(args);
      options?.onProgress?.({ progress: 1, total: 4 });
      options?.onProgress?.({ progress: 5, total: 4 });
      return { isError, content: [{ type: "text", text: "result" }] };
    },
    listToolsPage: unused,
    listResources: unused,
    readResource: unused,
    listPrompts: unused,
    getPrompt: unused,
    onToolsChanged: () => () => {},
    invalidate() {},
    close: unused,
  };
  for (const live of [false, true])
    for (const forward of [false, true]) {
      const source = {
        name: "up",
        client,
        include: ["save"],
        forwardControls: forward ? ["save"] : [],
      };
      const imported = live ? await createMcpGateway(source) : await fromMCP(source);
      try {
        const rt = createRuntime(Array.isArray(imported) ? { tools: imported } : imported);
        const req = { tool: "up.save", traceId: "trace", idempotencyKey: "order-1" };
        expect((await rt.invoke(req)).ok).toBe(false);
        expect((await rt.invoke({ ...req, dryRun: true })).ok).toBe(true);
        expect(sent).toEqual([]);
        for (const fail of [false, true]) {
          isError = fail;
          const progress: unknown[] = [];
          const result = await rt.invoke({
            ...req,
            confirmed: true,
            onProgress: (p) => progress.push(p),
          });
          expect(sent.splice(0)).toEqual([
            forward ? { _confirm: true, _idempotencyKey: "order-1" } : {},
          ]);
          expect(progress).toEqual(
            [25, 100].map((value) => ({ id: "trace", state: "running", progress: value })),
          );
          if (fail)
            expect(result).toMatchObject({
              ok: false,
              error: { subtype: "mcp_tool_error", retryable: false },
            });
          else
            expect(result).toMatchObject({
              ok: true,
              data: { content: [{ type: "text", text: "result" }] },
            });
        }
      } finally {
        await imported.close();
      }
    }
});
