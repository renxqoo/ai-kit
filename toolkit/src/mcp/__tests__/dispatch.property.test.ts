import { expect, it } from "bun:test";
import {
  ApiError,
  createHttpCatalog,
  createRuntime,
  defineService,
  defineTool,
} from "@myriosx/toolkit/core";
import { createHttpMcpHandler } from "../index.js";
import { app, post, call, list } from "./http-fixture.js";

it("direct and meta calls preserve typed errors for invalid result metadata and diagnostics", async () => {
  const runtime = createRuntime({
    tools: [
      defineTool({ name: "read", run: () => ({ data: [], meta: { id: 123n } }) }),
      defineTool({
        name: "find",
        run() {
          throw new ApiError({
            subtype: "missing",
            code: 404,
            message: "Not found",
            details: { id: 42n },
          });
        },
      }),
    ],
  });
  for (const mode of ["direct", "meta"] as const) {
    const mcp = createHttpMcpHandler({ ...app, runtime, mode });
    try {
      for (const [name, error] of Object.entries({
        read: { type: "internal", subtype: "contract_violation", retryable: false },
        find: { type: "api", subtype: "missing", code: 404 },
      })) {
        const params = mode === "direct" ? { name } : { name: "invoke_tool", arguments: { name } };
        const response = await post(mcp, "tools/call", params);
        const { result } = (await response.json()) as {
          result: { isError: boolean; structuredContent: unknown; content: { text: string }[] };
        };
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({ ok: false, error });
        expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
      }
    } finally {
      await mcp.close();
    }
  }
});

it("gateway openWorld is independent of dispatch location in direct and meta discovery", async () => {
  for (const openWorld of [false, true, undefined]) {
    const runtime = createRuntime({
      catalog: createHttpCatalog({
        baseUrl: "https://gateway.example",
        fetch: async () =>
          Response.json({
            version: "1",
            tools: [{ name: "compute", openWorld, policy: { mode: "read" } }],
          }),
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
          version: "1",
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
