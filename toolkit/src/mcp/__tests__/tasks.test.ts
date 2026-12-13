import { expect, it } from "bun:test";
import { createRuntime, defineTask } from "@myriosx/toolkit/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createMcpServer } from "../index.js";

it("MCP direct and meta calls forward task progress and distinguish failure from a finished result", async () => {
  for (const mode of ["direct", "meta"] as const) {
    let polls = 0;
    const runtime = createRuntime({
      tools: defineTask({
        name: "render",
        input: z.object({ title: z.string() }),
        intervalMs: 1,
        start: () => ({ state: "queued", id: "abc" }),
        status: (_, id) => {
          if (id === "bad") return { id, state: "failed", message: "job failed" };
          return polls++ === 0
            ? { id, state: "running", progress: 40 }
            : { id, state: "succeeded", progress: 100, data: { assetId: id } };
        },
      }),
    });
    const server = createMcpServer({ runtime, mode, name: "tasks", version: "1" }, "mcp-stdio");
    const client = new Client({ name: "reader", version: "1" });
    const [caller, receiver] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(receiver);
      await client.connect(caller);
      const progress: number[] = [];
      const wait = (id: string) =>
        client.callTool(
          mode === "direct"
            ? { name: "render_wait", arguments: { id } }
            : { name: "invoke_tool", arguments: { name: "render.wait", input: { id } } },
          undefined,
          { onprogress: (e) => progress.push(e.progress) },
        );
      expect((await wait("abc")).structuredContent).toMatchObject({
        ok: true,
        data: { assetId: "abc" },
      });
      expect(progress).toEqual([40, 100]);
      const failed = await wait("bad");
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent).toMatchObject({
        ok: false,
        error: { subtype: "operation_failed" },
      });
    } finally {
      await client.close();
      await server.close();
    }
  }
});
