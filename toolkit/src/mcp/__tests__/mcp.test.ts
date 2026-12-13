import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { PassThrough } from "node:stream";
import {
  createRuntime,
  defineTool,
  type AuthIdentity,
  type CatalogProvider,
  type ToolDescriptor,
} from "@myriosx/toolkit/core";
import * as z from "zod";
import {
  createHttpMcpHandler,
  META_TOOL_DESCRIBE,
  META_TOOL_INVOKE,
  META_TOOL_SEARCH,
  startStdioMcp,
} from "../index.js";

function mcpHeaders(token?: string, sessionId?: string): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  };
}

describe("@myriosx/toolkit/mcp — Stdio, Streamable HTTP, Adaptive/Meta-Tool, Multi-tenant OAuth 2.1", () => {
  it("runs Local Stdio MCP end-to-end with direct tools and WritePolicy controls", async () => {
    const deleteTool = defineTool({
      name: "orders.delete",
      description: "Delete an order",
      input: z.object({ id: z.string().min(1) }),
      policy: { mode: "write", confirmation: "required", dryRun: true },
      async run(_ctx, input) {
        return { data: { deleted: input.id } };
      },
    });
    const runtime = createRuntime({ tools: [deleteTool] });

    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const lines: string[] = [];
    let buffer = "";
    serverToClient.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      for (const line of parts) {
        if (line.trim()) lines.push(line);
      }
    });

    const waitForCount = async (expected: number) => {
      const deadline = Date.now() + 2000;
      while (lines.length < expected && Date.now() < deadline) {
        await Bun.sleep(5);
      }
      expect(lines.length).toBeGreaterThanOrEqual(expected);
    };

    const handle = await startStdioMcp({
      name: "test-stdio",
      version: "1.0.0",
      runtime,
      stdin: clientToServer,
      stdout: serverToClient,
    });

    try {
      const send = (msg: Record<string, unknown>) =>
        clientToServer.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);

      send({
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      });
      await waitForCount(1);
      send({ method: "notifications/initialized" });

      // List tools -> direct mode exposes `orders_delete` with destructiveHint
      send({ id: 2, method: "tools/list", params: {} });
      await waitForCount(2);
      const listResp = JSON.parse(lines[1]!) as {
        result: { tools: Array<{ name: string; annotations?: { destructiveHint?: boolean } }> };
      };
      expect(listResp.result.tools[0]?.name).toBe("orders_delete");
      expect(listResp.result.tools[0]?.annotations?.destructiveHint).toBe(true);

      // Call without _confirm -> isError confirmation required
      send({
        id: 3,
        method: "tools/call",
        params: { name: "orders_delete", arguments: { id: "o_1" } },
      });
      await waitForCount(3);
      const blocked = JSON.parse(lines[2]!) as {
        result: { isError?: boolean; structuredContent?: { error?: { type?: string } } };
      };
      expect(blocked.result.isError).toBe(true);
      expect(blocked.result.structuredContent?.error?.type).toBe("confirmation");

      // Call with _confirm: true -> succeeds
      send({
        id: 4,
        method: "tools/call",
        params: { name: "orders_delete", arguments: { id: "o_1", _confirm: true } },
      });
      await waitForCount(4);
      const ok = JSON.parse(lines[3]!) as {
        result: { isError?: boolean; structuredContent?: { data?: { deleted?: string } } };
      };
      expect(ok.result.isError).toBeFalsy();
      expect(ok.result.structuredContent?.data?.deleted).toBe("o_1");
    } finally {
      await handle.close();
    }
  });

  describe("Remote Streamable HTTP MCP (multi-tenant + RFC 9728 + adaptive mode)", () => {
    let httpServer: ReturnType<typeof Bun.serve>;
    let baseUrl: string;

    const toolCatalogByUser = new Map<string, ToolDescriptor[]>([
      [
        "alice",
        [
          {
            name: "orders.list",
            group: "orders",
            description: "List orders",
            inputSchema: { type: "object", properties: {} },
            policy: { mode: "read" },
            source: "remote",
          },
          {
            name: "orders.refund",
            group: "orders",
            description: "Refund an order",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
            policy: { mode: "write", confirmation: "required" },
            source: "remote",
          },
          {
            name: "billing.summary",
            group: "billing",
            description: "Monthly billing summary",
            inputSchema: { type: "object", properties: {} },
            policy: { mode: "read" },
            source: "remote",
          },
        ],
      ],
      [
        "bob",
        [
          {
            name: "orders.list",
            group: "orders",
            description: "List orders",
            inputSchema: { type: "object", properties: {} },
            policy: { mode: "read" },
            source: "remote",
          },
        ],
      ],
    ]);

    const dynamicCatalog: CatalogProvider = {
      async list(auth) {
        const tools = toolCatalogByUser.get(auth?.subject ?? "") ?? [];
        return { version: "v1", fetchedAt: Date.now(), tools };
      },
      async get(name, auth) {
        const tools = toolCatalogByUser.get(auth?.subject ?? "") ?? [];
        return tools.find((t) => t.name === name) ?? null;
      },
      async search(query, auth) {
        const tools = toolCatalogByUser.get(auth?.subject ?? "") ?? [];
        const q = query.trim().toLowerCase();
        return q
          ? tools.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(q))
          : tools;
      },
    };

    const runtime = createRuntime({
      catalog: dynamicCatalog,
      invoker: {
        async invoke(tool, input, ctx) {
          return { data: { caller: ctx.auth?.subject ?? null, tool: tool.name, input } };
        },
      },
    });

    const controller = createHttpMcpHandler({
      name: "company-mcp",
      version: "1.0.0",
      runtime,
      // Threshold = 2 -> Alice (3 tools) gets Meta-Tool mode; Bob (1 tool) gets Direct mode!
      mode: "adaptive",
      adaptiveThreshold: 2,
      oauth: {
        resource: "https://mcp.example.com/mcp",
        authorizationServers: ["https://auth.example.com"],
        scopesSupported: ["tools.read", "tools.write"],
        async verifyBearer(token): Promise<AuthIdentity | null> {
          if (token === "alice_jwt") return { subject: "alice", token };
          if (token === "bob_jwt") return { subject: "bob", token };
          return null;
        },
      },
    });

    beforeAll(() => {
      httpServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (req) => controller.fetch(req),
      });
      baseUrl = `http://127.0.0.1:${httpServer.port}`;
    });

    afterAll(async () => {
      await controller.close();
      void httpServer.stop(true);
    });

    it("serves healthz, RFC 9728 metadata, and challenges unauthenticated callers with WWW-Authenticate", async () => {
      const health = await fetch(`${baseUrl}/healthz`);
      expect(health.status).toBe(200);
      expect(((await health.json()) as { ok: boolean }).ok).toBe(true);

      const metaRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
      expect(metaRes.status).toBe(200);
      const meta = (await metaRes.json()) as {
        resource: string;
        authorization_servers: string[];
      };
      expect(meta.resource).toBe("https://mcp.example.com/mcp");
      expect(meta.authorization_servers).toEqual(["https://auth.example.com"]);

      const unauth = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: mcpHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(unauth.status).toBe(401);
      const wwwAuth = unauth.headers.get("www-authenticate") ?? "";
      expect(wwwAuth).toContain(
        'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
      );
      expect(wwwAuth).not.toContain('error="invalid_token"');
    });

    it("isolates per-account dynamic tool lists and switches adaptively between Direct and Meta-Tool modes", async () => {
      // Bob has 1 tool <= threshold(2) -> Direct mode
      const bobListRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: mcpHeaders("bob_jwt"),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(bobListRes.status).toBe(200);
      const bobList = (await bobListRes.json()) as { result: { tools: Array<{ name: string }> } };
      expect(bobList.result.tools.map((t) => t.name)).toEqual(["orders_list"]);

      // Bob cannot call Alice's privileged tool
      const bobForbiddenRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: mcpHeaders("bob_jwt"),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "orders_refund", arguments: { id: "o_1", _confirm: true } },
        }),
      });
      const bobForbidden = (await bobForbiddenRes.json()) as {
        result: { isError?: boolean; structuredContent?: { error?: { subtype?: string } } };
      };
      expect(bobForbidden.result.isError).toBe(true);
      expect(bobForbidden.result.structuredContent?.error?.subtype).toBe("tool_not_found");

      // Alice has 3 tools > threshold(2) -> Adaptive mode switches to 3 Meta-Tools!
      const aliceListRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: mcpHeaders("alice_jwt"),
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
      });
      const aliceList = (await aliceListRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(aliceList.result.tools.map((t) => t.name)).toEqual([
        META_TOOL_SEARCH,
        META_TOOL_DESCRIBE,
        META_TOOL_INVOKE,
      ]);

      // Alice uses search_tools -> describe_tool -> invoke_tool
      const searchRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: mcpHeaders("alice_jwt"),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: META_TOOL_SEARCH, arguments: { query: "refund" } },
        }),
      });
      const searched = (await searchRes.json()) as {
        result: {
          structuredContent: {
            ok: boolean;
            tool: string;
            data: Array<{ name: string }>;
            meta: { count: number; catalogVersion: string };
          };
        };
      };
      expect(searched.result.structuredContent.ok).toBe(true);
      expect(searched.result.structuredContent.tool).toBe(META_TOOL_SEARCH);
      expect(searched.result.structuredContent.data.map((t) => t.name)).toEqual(["orders.refund"]);
      expect(searched.result.structuredContent.meta.count).toBe(1);

      const describeRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: mcpHeaders("alice_jwt"),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 41,
          method: "tools/call",
          params: { name: META_TOOL_DESCRIBE, arguments: { name: "orders.refund" } },
        }),
      });
      const described = (await describeRes.json()) as {
        result: {
          structuredContent: { ok: boolean; tool: string; data: { name: string } };
        };
      };
      expect(described.result.structuredContent.ok).toBe(true);
      expect(described.result.structuredContent.tool).toBe(META_TOOL_DESCRIBE);
      expect(described.result.structuredContent.data.name).toBe("orders.refund");

      const invokeRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: mcpHeaders("alice_jwt"),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: META_TOOL_INVOKE,
            arguments: { name: "orders.refund", input: { id: "o_99" }, confirmed: true },
          },
        }),
      });
      const invoked = (await invokeRes.json()) as {
        result: {
          isError?: boolean;
          structuredContent: {
            data: { caller: string; tool: string; input: Record<string, unknown> };
          };
        };
      };
      expect(invoked.result.isError).toBeFalsy();
      expect(invoked.result.structuredContent.data).toEqual({
        caller: "alice",
        tool: "orders.refund",
        input: { id: "o_99" },
      });
    });

    it("enforces tenant session isolation in stateful Streamable HTTP mode", async () => {
      const statefulController = createHttpMcpHandler({
        name: "stateful-mcp",
        version: "1.0.0",
        runtime,
        stateful: true,
        enableJsonResponse: true,
        oauth: {
          resource: "https://mcp.example.com/mcp",
          authorizationServers: ["https://auth.example.com"],
          async verifyBearer(token): Promise<AuthIdentity | null> {
            if (token === "alice_jwt") return { subject: "alice", token };
            if (token === "bob_jwt") return { subject: "bob", token };
            return null;
          },
        },
      });
      const srv = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (req) => statefulController.fetch(req),
      });
      const url = `http://127.0.0.1:${srv.port}/mcp`;

      try {
        // Alice initializes a stateful session
        const initRes = await fetch(url, {
          method: "POST",
          headers: mcpHeaders("alice_jwt"),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "alice-client", version: "1.0.0" },
            },
          }),
        });
        expect(initRes.status).toBe(200);
        const sessionId = initRes.headers.get("mcp-session-id");
        expect(sessionId).toBeTruthy();

        // Bob tries to reuse Alice's session ID -> strictly rejected with unified 403 error envelope
        const hijackRes = await fetch(url, {
          method: "POST",
          headers: mcpHeaders("bob_jwt", sessionId!),
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        });
        expect(hijackRes.status).toBe(403);
        const hijackBody = (await hijackRes.json()) as {
          ok: boolean;
          error: { type: string; subtype: string; code: number };
        };
        expect(hijackBody.ok).toBe(false);
        expect(hijackBody.error.type).toBe("authorization");
        expect(hijackBody.error.subtype).toBe("session_forbidden");
        expect(hijackBody.error.code).toBe(403);
      } finally {
        await statefulController.close();
        void srv.stop(true);
      }
    });
  });
});
