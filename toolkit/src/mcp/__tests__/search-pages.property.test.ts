import { expect, it } from "bun:test";
import { createHttpCatalog, createRuntime, defineTool } from "@myriosx/toolkit/core";
import * as z from "zod";
import { createHttpMcpHandler } from "../index.js";
import { app, call, list } from "./http-fixture.js";

it.each(["first", "next"])(
  "adaptive search checks the final exposure mode on the %s page when filtered names stay unchanged",
  async (page) => {
    let reads = 0;
    const runtime = createRuntime({
      catalog: createHttpCatalog({
        baseUrl: "https://gateway.example",
        fetch: async () => {
          const names = ["orders.read", "orders.list"];
          if (++reads === 1) names.push("other.read");
          return Response.json({
            version: "same",
            tools: names.map((name) => ({ name, policy: { mode: "read" } })),
          });
        },
      }),
    });
    const mcp = createHttpMcpHandler({ ...app, runtime, adaptiveThreshold: 2 });
    try {
      const search = (args: Record<string, unknown>) =>
        call(mcp, "search_tools", { group: "orders", limit: 1, ...args });
      if (page === "first") {
        await list(mcp);
        const result = await search({ refresh: true });
        expect(result.error?.subtype).toBe("tool_not_found");
        expect(result.meta?.pagination?.nextToken).toBeUndefined();
      } else {
        const cursor = (await search({})).meta?.pagination?.nextToken;
        expect(cursor).toBeDefined();
        expect(await search({ cursor, refresh: true })).toMatchObject({
          error: { subtype: "invalid_argument", details: { param: "cursor" } },
        });
      }
      expect((await list(mcp))?.map((t) => t.name)).toEqual(["orders_read", "orders_list"]);
      expect(reads).toBe(2);
    } finally {
      await mcp.close();
    }
  },
);

it("an adaptive search continuation cannot become a business call after the catalog shrinks", async () => {
  let large = true;
  const calls: unknown[] = [];
  const runtime = createRuntime({
    tools: [
      defineTool({
        name: "search.tools",
        input: z.looseObject({ cursor: z.string() }),
        policy: { mode: "write" },
        run(_, input) {
          calls.push(input.cursor);
          return { data: input };
        },
      }),
    ],
    catalog: createHttpCatalog({
      baseUrl: "https://gateway.example",
      ttlMs: 0,
      fetch: async () =>
        Response.json({
          version: "1",
          tools: large ? [{ name: "orders.read", policy: { mode: "read" } }] : [],
        }),
    }),
  });
  const adaptive = createHttpMcpHandler({ ...app, runtime, adaptiveThreshold: 1 });
  const direct = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
  try {
    const first = await call(adaptive, "search_tools", { limit: 1 });
    const cursor = first.meta?.pagination?.nextToken;
    expect(cursor).toBeDefined();
    large = false;
    const next = await call(adaptive, "search_tools", { cursor, limit: 1 });
    expect(calls).toEqual([]);
    expect(next).toMatchObject({
      error: { subtype: "invalid_argument", details: { param: "cursor" } },
    });
    for (const mcp of [direct, adaptive]) {
      expect(await call(mcp, "search_tools", { cursor: "business" })).toMatchObject({
        data: { cursor: "business" },
      });
    }
    expect(calls).toEqual(["business", "business"]);
  } finally {
    await Promise.all([adaptive.close(), direct.close()]);
  }
});

it("meta search rejects invalid limits and cursors, including stale or mismatched pages", async () => {
  let version = "v1";
  let names = ["orders.read", "orders.export", "orders.list"];
  let reads = 0;
  const runtime = createRuntime({
    catalog: createHttpCatalog({
      baseUrl: "https://gateway.example",
      fetch: async () => {
        reads++;
        return Response.json({
          version,
          tools: names.map((name) => ({ name, policy: { mode: "read" } })),
        });
      },
    }),
  });
  const mcp = createHttpMcpHandler({ ...app, runtime, mode: "meta" });
  const search = (args: Record<string, unknown>) => call(mcp, "search_tools", args);
  const invalid = (param: string) => ({
    error: { type: "validation", subtype: "invalid_argument", details: { param } },
  });
  try {
    const first = await search({ limit: 1 });
    const cursor = first.meta?.pagination?.nextToken;
    expect(cursor).toBeDefined();
    expect(first.data).toMatchObject([{ name: "orders.read" }]);
    for (const limit of [0, -1, 101, 1.5, "2", true, null]) {
      expect(await search({ limit })).toMatchObject(invalid("limit"));
    }
    for (const bad of ["", " ", "bogus", cursor + "x", 1, null, {}]) {
      expect(await search({ cursor: bad })).toMatchObject(invalid("cursor"));
    }
    expect(await search({ cursor, query: "orders" })).toMatchObject(invalid("cursor"));
    expect(await search({ cursor, group: "orders" })).toMatchObject(invalid("cursor"));
    expect((await search({ cursor, verbose: true })).data).toMatchObject([
      { name: "orders.export", inputSchema: { type: "object" } },
      { name: "orders.list", inputSchema: { type: "object" } },
    ]);
    expect(reads).toBe(1);
    version = "v2";
    expect(await search({ cursor, refresh: true })).toMatchObject(invalid("cursor"));
    version = "v1";
    names = [...names].reverse();
    expect(await search({ cursor, refresh: true })).toMatchObject(invalid("cursor"));
    expect(reads).toBe(3);
    expect(await search({ limit: 1 })).toMatchObject({ data: [{ name: "orders.list" }] });
  } finally {
    await mcp.close();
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

it("every subset of five tools traverses exactly once for all page size sequences of one or two", async () => {
  const universe = ["orders.a", "docs.b", "orders.c", "docs.d", "orders.e"];
  for (let mask = 0; mask < 32; mask++) {
    const names = universe.filter((_, i) => mask & (1 << i));
    const tools = names.map((name) => defineTool({ name, run: () => ({ data: null }) }));
    const mcp = createHttpMcpHandler({ ...app, mode: "meta", runtime: createRuntime({ tools }) });
    try {
      for (const group of ["", "orders"]) {
        const expected = names.filter((n) => !group || n.startsWith(group + "."));
        async function walk(offset: number, cursor?: string) {
          for (const limit of [1, 2]) {
            const page = await call(mcp, "search_tools", {
              group,
              limit,
              cursor,
              verbose: limit === 2,
            });
            const rows = page.data as { name: string }[];
            const end = Math.min(offset + limit, expected.length);
            expect(rows.map((t) => t.name)).toEqual(expected.slice(offset, end));
            expect(page.meta).toMatchObject({
              count: end - offset,
              pagination: { total: expected.length, complete: end === expected.length },
            });
            const next = page.meta?.pagination?.nextToken;
            if (end < expected.length) {
              expect(typeof next).toBe("string");
              await walk(end, next);
            } else expect(next).toBeUndefined();
          }
        }
        await walk(0);
      }
    } finally {
      await mcp.close();
    }
  }
});
