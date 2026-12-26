import { expect, it } from "bun:test";
import { createRuntime, defineTool, type ToolMeta } from "@myriosx/toolkit/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../index.js";

const tools = Array.from({ length: 137 }, (_, i) =>
  defineTool({
    name: (i % 3 ? "orders." : "reports.") + "get" + i,
    description: i % 2 ? "Open ticket" : "Closed ticket",
    run: () => ({ data: null }),
  }),
);

it("adaptive search advertises bounded pages and returns every match in catalog order", async () => {
  const runtime = createRuntime({ tools });
  const server = createMcpServer({ name: "search", version: "1", runtime }, "mcp-stdio");
  const client = new Client({ name: "reader", version: "1" });
  const [caller, receiver] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(receiver);
    await client.connect(caller);
    const published = (await client.listTools()).tools.find((t) => t.name === "search_tools");
    expect(published?.inputSchema.properties).toMatchObject({
      limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
      cursor: { type: "string", minLength: 1 },
    });
    const search = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "search_tools", arguments: args });
      expect(result.isError).toBeFalsy();
      return result.structuredContent as { data: { name: string }[]; meta: ToolMeta };
    };
    const first = await search({});
    expect(first.data).toHaveLength(25);
    expect(first.meta).toMatchObject({
      catalogVersion: "local",
      count: 25,
      pagination: { complete: false, total: 137, nextToken: expect.any(String) },
    });
    const second = await search({ cursor: first.meta.pagination!.nextToken, limit: 100 });
    expect(second.data).toHaveLength(100);
    const last = await search({ cursor: second.meta.pagination!.nextToken, limit: 12 });
    expect(last.meta).toEqual({
      count: 12,
      catalogVersion: "local",
      pagination: { complete: true, total: 137 },
    });
    expect([...first.data, ...second.data, ...last.data].map((t) => t.name)).toEqual(
      tools.map((t) => t.descriptor.name),
    );

    const expected = tools.filter((_, i) => i % 3 && i % 2).map((t) => t.descriptor);
    for (const verbose of [true, false]) {
      const results: { name: string }[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < Math.ceil(expected.length / 7); page++) {
        const { data, meta } = await search({
          query: "TICKET open",
          group: "orders",
          limit: 7,
          verbose,
          cursor,
        });
        results.push(...data);
        expect(meta.count).toBe(data.length);
        expect(meta.pagination?.total).toBe(expected.length);
        expect(meta.pagination?.complete).toBe(results.length === expected.length);
        cursor = meta.pagination?.nextToken;
      }
      expect(cursor).toBeUndefined();
      if (verbose) expect(results).toEqual(expected);
      else {
        expect(results.map((t) => t.name)).toEqual(expected.map((t) => t.name));
        for (const tool of results) expect(tool).not.toHaveProperty("inputSchema");
      }
    }
    expect(await search({ group: "absent" })).toMatchObject({
      data: [],
      meta: { count: 0, pagination: { total: 0, complete: true } },
    });
  } finally {
    await client.close();
    await server.close();
  }
});
