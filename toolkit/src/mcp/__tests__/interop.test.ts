import { expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { join } from "node:path";
import { createRuntime, createHttpCatalog, createCli } from "../../index.js";
import { createHttpMcpHandler } from "../index.js";
import { app } from "./http-fixture.js";

it("stdio, Streamable HTTP, plain JSON-RPC and CLI flags honor the same live catalog and dispatch only valid calls", async () => {
  const calls: unknown[] = [];
  const accepted = { ids: [1, 2], quantity: 5 };
  const inputs = [accepted, { ids: [1, 1], quantity: 5 }, { ids: [1, 2], quantity: 4 }];
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["ids", "quantity"],
    properties: {
      ids: { type: "array", items: { type: "integer" }, uniqueItems: true },
      quantity: { type: "integer", multipleOf: 5 },
    },
  };
  let malformed = false;
  const gateway = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname === "/v1/tools")
        return Response.json({
          version: "1",
          tools: [
            {
              name: "batch",
              policy: { mode: "read" },
              inputSchema: malformed ? { ...schema, badRule: true } : schema,
            },
          ],
        });
      if (new URL(req.url).pathname !== "/v1/tools/batch/invoke")
        return new Response(null, { status: 404 });
      const { input } = (await req.json()) as { input: unknown };
      calls.push(input);
      return Response.json({ data: input });
    },
  });
  const catalog = createHttpCatalog({ baseUrl: gateway.url.href });
  const runtime = createRuntime({ catalog });
  const mcp = createHttpMcpHandler({ ...app, runtime, mode: "meta" });
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: mcp.fetch });
  const endpoint = new URL("/mcp", proxy.url);
  try {
    const sink = { write(_data: string) {} };
    const cli = createCli({ ...app, runtime });
    for (const [i, { ids, quantity }] of inputs.entries()) {
      const exit = await cli.execute(
        [
          "batch",
          "--ids",
          String(ids[0]),
          "--ids",
          String(ids[1]),
          "--quantity",
          String(quantity),
          "--json",
        ],
        { stdout: sink, stderr: sink },
      );
      expect(exit === 0).toBe(i === 0);
    }
    const transports = [
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dir, "stdio-fixture.ts"), gateway.url.href],
      }),
      new StreamableHTTPClientTransport(endpoint),
    ];
    for (const transport of transports) {
      const client = new Client({ name: "interop", version: "1" });
      const meta = transport instanceof StreamableHTTPClientTransport;
      const name = meta ? "invoke_tool" : "batch";
      try {
        await client.connect(transport);
        expect((await client.listTools()).tools.map((t) => t.name)).toContain(name);
        for (const [i, input] of inputs.entries()) {
          const result = await client.callTool({
            name,
            arguments: meta ? { name: "batch", input } : input,
          });
          expect(Boolean(result.isError)).toBe(i !== 0);
          if (i === 0) expect(result.structuredContent).toMatchObject({ data: accepted });
          else
            expect(result.structuredContent).toMatchObject({
              error: { subtype: "invalid_argument" },
            });
        }
      } finally {
        await client.close();
      }
    }
    for (const [i, input] of inputs.entries()) {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: i + 1,
          method: "tools/call",
          params: { name: "invoke_tool", arguments: { name: "batch", input } },
        }),
      });
      const { result } = (await res.json()) as { result: { isError?: boolean } };
      expect(Boolean(result.isError)).toBe(i !== 0);
    }
    expect(calls).toEqual(Array(4).fill(accepted));
    malformed = true;
    await expect(catalog.list(null, { refresh: true })).rejects.toMatchObject({
      subtype: "invalid_catalog_response",
    });
  } finally {
    await mcp.close();
    await proxy.stop(true);
    await gateway.stop(true);
  }
}, 15000);
