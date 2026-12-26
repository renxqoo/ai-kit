import { expect, it } from "bun:test";
import { createRuntime, defineTool } from "@myriosx/toolkit/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as z from "zod";
import { createMcpServer } from "../index.js";

it.each(["direct", "meta"] as const)(
  "%s calls keep write controls, progress and results scoped to each request",
  async (mode) => {
    const writes: string[] = [];
    const tool = defineTool({
      name: "batch.save",
      // The direct wrapper must avoid the declared input and _confirm fields.
      input: z.object({ input: z.number(), _confirm: z.string() }),
      policy: { mode: "write", confirmation: "required", idempotency: "required", dryRun: true },
      async run(ctx, data) {
        writes.push(data._confirm);
        ctx.onProgress?.({ id: data._confirm, state: "queued" });
        await Promise.resolve();
        ctx.onProgress?.({ id: data._confirm, state: "running", progress: data.input });
        return { data: { ...data, key: ctx.idempotencyKey, channel: ctx.channel } };
      },
    });
    const runtime = createRuntime({ tools: [tool] });
    const server = createMcpServer({ name: "batch", version: "1", runtime, mode }, "mcp-stdio");
    const client = new Client({ name: "caller", version: "1" });
    const [caller, receiver] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(receiver);
      await client.connect(caller);
      const direct = mode === "direct";
      const name = direct ? "batch_save" : "invoke_tool";
      const published = (await client.listTools()).tools.find((entry) => entry.name === name);
      expect(published?.inputSchema.required).toEqual([direct ? "_input" : "name"]);
      const args = (input: number) => {
        const data = { input, _confirm: "business-" + input };
        const key = "key-" + input;
        return direct
          ? { _input: data, _confirm: true, _idempotencyKey: key }
          : { name: "batch.save", input: data, confirmed: true, idempotencyKey: key };
      };

      for (const [control, value] of [
        [direct ? "_dryRun" : "dryRun", "false"],
        [direct ? "_confirm" : "confirmed", 1],
        [direct ? "_idempotencyKey" : "idempotencyKey", false],
      ] as const) {
        const result = await client.callTool({ name, arguments: { ...args(1), [control]: value } });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          ok: false,
          error: { subtype: "invalid_argument", details: { param: control } },
        });
      }
      expect(writes).toEqual([]);

      await Promise.all(
        [0, 27].map(async (input) => {
          const progress: unknown[] = [];
          const result = await client.callTool({ name, arguments: args(input) }, undefined, {
            onprogress: (event) => progress.push(event),
          });
          expect(progress).toEqual([{ progress: input, total: 100, message: "running" }]);
          expect(result.structuredContent).toEqual({
            ok: true,
            tool: "batch.save",
            data: {
              input,
              _confirm: "business-" + input,
              key: "key-" + input,
              channel: "mcp-stdio",
            },
          });
          expect(result.content).toEqual([
            { type: "text", text: JSON.stringify(result.structuredContent) },
          ]);
        }),
      );
      expect(writes.sort()).toEqual(["business-0", "business-27"]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  },
);
