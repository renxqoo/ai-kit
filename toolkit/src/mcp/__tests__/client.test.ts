import { expect, it } from "bun:test";
import { join } from "node:path";
import { defineTool, createRuntime } from "../../index.js";
import { createMcpClient, serveMcp, type McpTrace } from "../index.js";

const ping = defineTool({ name: "ping", run: (ctx) => ({ data: { trace: ctx.traceId } }) });

it("negotiates HTTP, traces calls and exposes only visible resources and prompts", async () => {
  const traces: McpTrace[] = [];
  const server = await serveMcp({
    name: "content",
    tools: [ping],
    port: 0,
    resources: [
      { name: "guide", uri: "docs://guide", read: () => "Hello" },
      { name: "hidden", uri: "docs://hidden", visible: () => false, read: () => "private" },
    ],
    prompts: [
      {
        name: "greet",
        arguments: [{ name: "who", required: true }],
        get: (args) => "Hello " + args.who,
      },
    ],
  });
  try {
    const client = await createMcpClient({
      url: server.url,
      onTrace: (event) => traces.push(event),
    });
    try {
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["ping"]);
      tools[0]!.name = "mutated";
      expect((await client.listTools())[0]!.name).toBe("ping");
      expect(
        (await client.callTool("ping", {}, { traceId: "test-trace" })).structuredContent,
      ).toMatchObject({ data: { trace: "test-trace" } });
      expect(traces.some((t) => t.traceId === "test-trace" && t.ok)).toBe(true);
      expect((await client.listResources()).map((r) => r.uri)).toEqual(["docs://guide"]);
      expect((await client.readResource("docs://guide")).contents[0]).toMatchObject({
        text: "Hello",
      });
      await expect(client.readResource("docs://hidden")).rejects.toMatchObject({
        subtype: "mcp_protocol_error",
      });
      expect((await client.listPrompts()).map((p) => p.name)).toEqual(["greet"]);
      expect(
        (await client.getPrompt("greet", { who: "world" })).messages[0]?.content,
      ).toMatchObject({ text: "Hello world" });
      await expect(client.getPrompt("greet")).rejects.toMatchObject({
        subtype: "mcp_protocol_error",
      });
    } finally {
      await client.close();
    }
    await expect(client.listTools()).rejects.toMatchObject({ subtype: "mcp_closed" });
  } finally {
    await Promise.all([server.close(), server.close()]);
  }
});

it("the stdio client launches a CLI and exchanges tool calls", async () => {
  const client = await createMcpClient({
    command: process.execPath,
    args: [join(import.meta.dir, "../../../../examples/static-cli/src/index.ts"), "mcp"],
  });
  try {
    expect((await client.listTools()).map((t) => t.name)).toContain("hello_greet");
    expect((await client.callTool("hello_greet", { name: "Ada" })).structuredContent).toMatchObject(
      { data: { greeting: "Hello, Ada." } },
    );
  } finally {
    await client.close();
  }
});

it("stateful clients invalidate their tool cache on a live catalog notification", async () => {
  const server = await serveMcp({
    name: "change",
    runtime: createRuntime({ tools: [ping] }),
    stateful: true,
    port: 0,
  });
  try {
    const client = await createMcpClient({ url: server.url });
    try {
      const changed = Promise.withResolvers<void>();
      const off = client.onToolsChanged(changed.resolve);
      await client.listTools();
      expect(await server.notifyToolsChanged()).toBe(1);
      await changed.promise;
      off();
    } finally {
      await client.close();
    }
  } finally {
    await server.close();
  }
});

it("fails malformed routing and duplicate content at startup and drains SSE subscriptions on shutdown", async () => {
  const base = { name: "demo", tools: [ping], port: 0 };
  for (const mcpPath of ["mcp", "/my path", "/healthz", "/mcp?q=1"])
    await expect(serveMcp({ ...base, mcpPath })).rejects.toMatchObject({
      subtype: "invalid_argument",
    });
  const resource = { name: "guide", uri: "docs://guide", read: () => "ok" };
  await expect(serveMcp({ ...base, resources: [resource, resource] })).rejects.toMatchObject({
    subtype: "invalid_argument",
  });
  const server = await serveMcp({
    ...base,
    stateful: true,
    mcpPath: "/local",
    shutdownTimeoutMs: 3000,
  });
  const client = await createMcpClient({ url: server.url });
  try {
    await client.listTools();
    const start = performance.now();
    await server.close();
    expect(performance.now() - start).toBeLessThan(1500);
  } finally {
    await client.close();
    await server.close();
  }
});
