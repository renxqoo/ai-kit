import { describe, expect, it } from "bun:test";
import {
  createHttpCatalog,
  createJwksBearerVerifier,
  createLruCacheStore,
  createRuntime,
  defineTool,
  type AuthIdentity,
} from "@ai-kit/core";
import * as z from "zod";
import { forAll } from "../../../core/src/__tests__/pbt.js";
import {
  createHttpMcpHandler,
  META_TOOL_DESCRIBE,
  META_TOOL_INVOKE,
  META_TOOL_SEARCH,
} from "../index.js";

function mcpHeaders(token?: string, sessionId?: string): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  };
}

describe("@ai-kit/mcp — Property Tests for Mode Switching, Isolation, SSE, & Error Contracts", () => {
  it("P9a: Adaptive mode exposes exact direct tools iff count <= threshold and 3 meta-tools iff count > threshold", async () => {
    await forAll({ runs: 25, seed: 901 }, async (rng) => {
      const count = rng.int(0, 32);
      const threshold = rng.int(1, 25);
      const tools = Array.from({ length: count }, (_, i) =>
        defineTool({
          name: `domain.op${i}`,
          description: `Op ${i}`,
          async run() {
            return { data: { i } };
          },
        }),
      );
      const mcp = createHttpMcpHandler({
        name: "adaptive-pbt",
        version: "1.0.0",
        runtime: createRuntime({ tools }),
        mode: "adaptive",
        adaptiveThreshold: threshold,
      });

      const res = await mcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders(),
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
      if (count <= threshold) {
        expect(body.result.tools.length).toBe(count);
      } else {
        expect(body.result.tools.map((t) => t.name)).toEqual([
          META_TOOL_SEARCH,
          META_TOOL_DESCRIBE,
          META_TOOL_INVOKE,
        ]);
      }
    });
  });

  it("P9b (B12/H7): Direct mode never hijacks `search.tools` / `describe.tool` / `invoke.tool`, and meta `invoke_tool` rejects non-object input", async () => {
    const bizSearch = defineTool({
      name: "search.tools",
      description: "Search hardware tools",
      input: z.object({ term: z.string() }),
      async run(_ctx, input) {
        return { data: { hardware: input.term } };
      },
    });
    const mcpDirect = createHttpMcpHandler({
      name: "direct-no-hijack",
      version: "1.0.0",
      runtime: createRuntime({ tools: [bizSearch] }),
      mode: "direct",
    });

    const directResp = await mcpDirect.fetch(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: mcpHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "search_tools", arguments: { term: "hammer" } },
        }),
      }),
    );
    const directBody = (await directResp.json()) as {
      result: { isError?: boolean; structuredContent: { data?: { hardware?: string } } };
    };
    expect(directBody.result.isError).toBeFalsy();
    expect(directBody.result.structuredContent.data?.hardware).toBe("hammer");

    // Meta invoke_tool rejects every non-object input shape
    const optTool = defineTool({
      name: "items.list",
      description: "List items",
      input: z.object({ status: z.string().optional() }),
      async run(_ctx, i) {
        return { data: { received: i } };
      },
    });
    const mcpMeta = createHttpMcpHandler({
      name: "meta-strict",
      version: "1.0.0",
      runtime: createRuntime({ tools: [optTool] }),
      mode: "meta",
    });

    for (const badInput of ['{"status":"paid"}', 123, true, null, ["a"]]) {
      const resp = await mcpMeta.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders(),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: META_TOOL_INVOKE, arguments: { name: "items.list", input: badInput } },
          }),
        }),
      );
      const body = (await resp.json()) as {
        result: { isError?: boolean; structuredContent?: { error?: { type?: string } } };
      };
      expect(body.result.isError).toBe(true);
      expect(body.result.structuredContent?.error?.type).toBe("validation");
    }
  });

  it("P9c (B4/B14/C5/H2/H4/H6): Concurrent stateful auth never cross-contaminates, stateless SSE completes cleanly, verifier outages return 503, and notifyToolsChanged invalidates cache", async () => {
    // 1. Concurrent stateful per-request auth isolation across 16 interleaved calls
    const whoami = defineTool({
      name: "whoami",
      description: "Echo caller token",
      input: z.object({ delayMs: z.number().int().min(0).max(25) }),
      async run(ctx, input) {
        if (input.delayMs > 0) await Bun.sleep(input.delayMs);
        return { data: { token: ctx.auth?.token ?? null } };
      },
    });

    const statefulMcp = createHttpMcpHandler({
      name: "concurrent-stateful",
      version: "1.0.0",
      runtime: createRuntime({ tools: [whoami] }),
      stateful: true,
      enableJsonResponse: true,
      oauth: {
        resource: "https://mcp.example/mcp",
        authorizationServers: ["https://auth.example"],
        async verifyBearer(token): Promise<AuthIdentity | null> {
          if (token === "OUTAGE") throw new Error("AS down");
          return { subject: "alice", token };
        },
      },
    });

    try {
      // AS outage returns 503 (never 401!)
      const outageRes = await statefulMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders("OUTAGE"),
          body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} }),
        }),
      );
      expect(outageRes.status).toBe(503);

      // Initialize session
      const initRes = await statefulMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders("tok_init"),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "c", version: "1" },
            },
          }),
        }),
      );
      const sid = initRes.headers.get("mcp-session-id")!;

      // Fire 16 interleaved calls with different tokens and staggered streaming bodies
      const calls = Array.from({ length: 16 }, (_, idx) => {
        const expectedToken = `TOKEN_${idx}`;
        const bodyStream = new ReadableStream({
          async start(ctrl) {
            await Bun.sleep((16 - idx) % 7);
            ctrl.enqueue(
              new TextEncoder().encode(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 10 + idx,
                  method: "tools/call",
                  params: { name: "whoami", arguments: { delayMs: idx % 5 } },
                }),
              ),
            );
            ctrl.close();
          },
        });
        return statefulMcp
          .fetch(
            new Request("http://127.0.0.1/mcp", {
              method: "POST",
              headers: mcpHeaders(expectedToken, sid),
              body: bodyStream,
            }),
          )
          .then(async (r) => {
            const json = (await r.json()) as {
              result: { structuredContent: { data: { token: string } } };
            };
            expect(json.result.structuredContent.data.token).toBe(expectedToken);
          });
      });
      await Promise.all(calls);
    } finally {
      await statefulMcp.close();
    }

    // 2. Stateless SSE returns full non-empty response stream
    const sseMcp = createHttpMcpHandler({
      name: "stateless-sse",
      version: "1.0.0",
      runtime: createRuntime({ tools: [whoami] }),
      stateful: false,
      enableJsonResponse: false,
    });
    const sseRes = await sseMcp.fetch(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: mcpHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 77,
          method: "tools/call",
          params: { name: "whoami", arguments: { delayMs: 10 } },
        }),
      }),
    );
    expect(sseRes.status).toBe(200);
    const ssePayload = await sseRes.text();
    expect(ssePayload).toContain('"id":77');
    expect(ssePayload).toContain('"ok":true');

    // 3. Broadcast notifyToolsChanged() invalidates cached dynamic catalog immediately
    let serverVersion = "v1";
    const dynCat = createHttpCatalog({
      baseUrl: "https://gw.example",
      cache: createLruCacheStore(100),
      ttlMs: 60_000,
      fetch: async () =>
        Response.json({
          version: serverVersion,
          tools: [
            {
              name: serverVersion === "v1" ? "orders.v1" : "orders.v2",
              description: "Versioned tool",
              inputSchema: { type: "object", properties: {} },
              policy: { mode: "read" },
            },
          ],
        }),
    });
    const dynMcp = createHttpMcpHandler({
      name: "dyn-notify",
      version: "1.0.0",
      runtime: createRuntime({ baseUrl: "https://gw.example", catalog: dynCat }),
      oauth: {
        resource: "https://mcp.example/mcp",
        authorizationServers: ["https://auth.example"],
        async verifyBearer(token) {
          return { subject: "alice", token, scopes: ["tools.read", "tools.write"] };
        },
      },
    });
    const firstList = (await (
      await dynMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders("a_tok"),
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      )
    ).json()) as { result: { tools: Array<{ name: string }> } };
    expect(firstList.result.tools.map((t) => t.name)).toEqual(["orders_v1"]);

    // Admin updates backend -> calls subject-scoped notifyToolsChanged without scopes -> next call sees v2!
    serverVersion = "v2";
    await dynMcp.notifyToolsChanged({ subject: "alice", token: "" });

    const secondList = (await (
      await dynMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders("a_tok"),
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        }),
      )
    ).json()) as { result: { tools: Array<{ name: string }> } };
    expect(secondList.result.tools.map((t) => t.name)).toEqual(["orders_v2"]);
  });

  it("P9d (M1/H1): Stateful maxSessions resists concurrent initialize bursts, idle TTL evicts without revival & frees slots, and malformed JWTs return 401 (never 503)", async () => {
    const ping = defineTool({
      name: "ping",
      description: "Ping",
      async run() {
        return { data: { pong: true } };
      },
    });
    const initBody = (id: number) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "burst", version: "1" },
        },
      });

    // 1. Concurrent initialize burst at maxSessions = 2: strictly 2 succeed (200), 4 rejected (503)
    const burstMcp = createHttpMcpHandler({
      name: "burst-cap",
      version: "1.0.0",
      runtime: createRuntime({ tools: [ping] }),
      stateful: true,
      enableJsonResponse: true,
      maxSessions: 2,
      sessionIdleTtlMs: 5000,
    });
    try {
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          burstMcp.fetch(
            new Request("http://127.0.0.1/mcp", {
              method: "POST",
              headers: mcpHeaders(),
              body: initBody(i + 1),
            }),
          ),
        ),
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 200, 503, 503, 503, 503]);
      for (const r of results.filter((res) => res.status === 503)) {
        const body = (await r.json()) as {
          ok: boolean;
          error: { type: string; subtype: string; code: number; retryable: boolean };
        };
        expect(body.ok).toBe(false);
        expect(body.error.type).toBe("network");
        expect(body.error.subtype).toBe("session_capacity_exceeded");
        expect(body.error.code).toBe(503);
        expect(body.error.retryable).toBe(true);
      }
    } finally {
      await burstMcp.close();
    }

    // 2. Idle TTL eviction: expired session returns 404 (not revived) and on-demand sweep frees capacity
    const ttlMcp = createHttpMcpHandler({
      name: "ttl-evict",
      version: "1.0.0",
      runtime: createRuntime({ tools: [ping] }),
      stateful: true,
      enableJsonResponse: true,
      maxSessions: 1,
      sessionIdleTtlMs: 40,
    });
    try {
      const s1Res = await ttlMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders(),
          body: initBody(1),
        }),
      );
      expect(s1Res.status).toBe(200);
      const s1Id = s1Res.headers.get("mcp-session-id")!;

      // Wait beyond idle TTL (still before background 100ms sweep timer fires!)
      await Bun.sleep(55);

      // Calling expired session directly MUST return unified 404 error envelope (never revive!)
      const staleRes = await ttlMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders(undefined, s1Id),
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        }),
      );
      expect(staleRes.status).toBe(404);
      const staleBody = (await staleRes.json()) as {
        ok: boolean;
        error: { type: string; subtype: string; code: number };
      };
      expect(staleBody.ok).toBe(false);
      expect(staleBody.error.type).toBe("api");
      expect(staleBody.error.subtype).toBe("session_expired");
      expect(staleBody.error.code).toBe(404);

      // Re-create a session, wait past TTL WITHOUT touching it, then open a new session -> on-demand sweep reclaims slot (200, not 503!)
      const s2Res = await ttlMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders(),
          body: initBody(3),
        }),
      );
      expect(s2Res.status).toBe(200);
      await Bun.sleep(55);

      const s3Res = await ttlMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders(),
          body: initBody(4),
        }),
      );
      expect(s3Res.status).toBe(200);
    } finally {
      await ttlMcp.close();
    }

    // 3. Malformed null-JSON JWT (`bnVsbA.bnVsbA.sig`) and hostile `aud: {"toString":null}` JWT
    // through JWKS verifier BOTH return HTTP 401 (never 503)
    const jwksMcp = createHttpMcpHandler({
      name: "jwks-401",
      version: "1.0.0",
      runtime: createRuntime({ tools: [ping] }),
      oauth: {
        resource: "https://mcp.example/mcp",
        authorizationServers: ["https://auth.example"],
        verifyBearer: createJwksBearerVerifier({
          jwksUri: "https://auth.example/.well-known/jwks.json",
          issuer: "https://auth.example",
          expectedResource: "https://mcp.example/mcp",
          fetch: async () => Response.json({ keys: [] }),
        }),
      },
    });
    const hostileAudJwt = `${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({
        iss: "https://auth.example",
        sub: "attacker",
        exp: Math.floor(Date.now() / 1000) + 3600,
        aud: { toString: null },
      }),
    ).toString("base64url")}.sig`;
    for (const badToken of ["bnVsbA.bnVsbA.sig", hostileAudJwt]) {
      const malformedRes = await jwksMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders(badToken),
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
      expect(malformedRes.status).toBe(401);
      expect(malformedRes.headers.get("www-authenticate")).toContain("invalid_token");
    }

    // 4. `close()` racing with stateful `initialize` returns 503 and leaves 0 leaked active sessions
    const closingMcp = createHttpMcpHandler({
      name: "close-race",
      version: "1.0.0",
      runtime: createRuntime({ tools: [ping] }),
      stateful: true,
      enableJsonResponse: true,
      oauth: {
        resource: "https://mcp.example/mcp",
        authorizationServers: ["https://auth.example"],
        async verifyBearer(token) {
          await Bun.sleep(15);
          return { subject: "alice", token };
        },
      },
    });
    const inflightInit = closingMcp.fetch(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: mcpHeaders("tok"),
        body: initBody(99),
      }),
    );
    await Bun.sleep(2);
    await closingMcp.close();
    const closedRes = await inflightInit;
    expect(closedRes.status).toBe(503);
    const closedBody = (await closedRes.json()) as {
      ok: boolean;
      error: { type: string; subtype: string; code: number };
    };
    expect(closedBody.ok).toBe(false);
    expect(closedBody.error.subtype).toBe("server_shutting_down");
    expect(closedBody.error.code).toBe(503);
    const health = (await (
      await closingMcp.fetch(new Request("http://127.0.0.1/healthz"))
    ).json()) as { activeSessions: number };
    expect(health.activeSessions).toBe(0);

    // 5. Unknown route (404), missing session header (400), and stateless GET (405) all use unified error envelope
    const notFoundRes = await jwksMcp.fetch(new Request("http://127.0.0.1/nope"));
    expect(notFoundRes.status).toBe(404);
    expect(
      ((await notFoundRes.json()) as { ok: boolean; error: { subtype: string } }).error.subtype,
    ).toBe("not_found");
    const methodNotAllowedRes = await createHttpMcpHandler({
      name: "stateless-405",
      version: "1.0.0",
      runtime: createRuntime({ tools: [ping] }),
    }).fetch(new Request("http://127.0.0.1/mcp", { method: "GET" }));
    expect(methodNotAllowedRes.status).toBe(405);
    expect(
      ((await methodNotAllowedRes.json()) as { ok: boolean; error: { subtype: string } }).error
        .subtype,
    ).toBe("method_not_allowed");
  });
});
