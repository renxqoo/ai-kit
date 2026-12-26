import { expect, it } from "bun:test";
import { createRuntime, defineTool } from "../../index.js";
import { createMcpClient, createHttpMcpHandler, createMcpGateway, fromMCP } from "../index.js";
import { app, endpoint } from "./http-fixture.js";

function fixture(stateful = false, maxConcurrentRequests = 4) {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const runtime = createRuntime({
    tools: [
      defineTool({
        name: "slow",
        async run(ctx) {
          ctx.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
          entered.resolve();
          await finish.promise;
          return { data: { done: true } };
        },
      }),
      defineTool({ name: "ping", run: () => ({ data: { ok: true } }) }),
    ],
  });
  const server = createHttpMcpHandler({
    ...app,
    runtime,
    stateful,
    maxConcurrentRequests,
    sessionIdleTtlMs: 1000,
  });
  const send = (url: string | URL, init?: RequestInit) =>
    server.fetch(new Request(String(url), init));
  return { entered, finish, aborted, server, send };
}

it("capacity rejection never tears down another call on the same stateful session", async () => {
  const f = fixture(true, 1);
  const client = await createMcpClient({ url: endpoint, fetch: f.send });
  try {
    const first = client.callTool("slow");
    const result = Promise.allSettled([first]);
    await f.entered.promise;
    await expect(client.callTool("ping")).rejects.toMatchObject({ code: 503 });
    f.finish.resolve();
    expect((await result)[0]).toMatchObject({
      status: "fulfilled",
      value: { structuredContent: { data: { done: true } } },
    });
  } finally {
    f.finish.resolve();
    await client.close();
    await f.server.close();
  }
});

it("aborting a stateless call releases the POST, not just the client promise", async () => {
  const f = fixture();
  const client = await createMcpClient({ url: endpoint, fetch: f.send });
  try {
    const abort = new AbortController();
    const first = client.callTool("slow", {}, { signal: abort.signal });
    await f.entered.promise;
    abort.abort();
    await expect(first).rejects.toMatchObject({ subtype: "cancelled" });
    expect(
      await Promise.race([f.aborted.promise.then(() => true), Bun.sleep(300).then(() => false)]),
    ).toBe(true);
    expect((await client.callTool("ping")).isError).not.toBe(true);
  } finally {
    f.finish.resolve();
    await client.close();
    await f.server.close();
  }
});

it("a lost reply never replays the operation and the next call recovers", async () => {
  const f = fixture();
  let starts = 0,
    calls = 0;
  const client = await createMcpClient({
    url: endpoint,
    fetch: async (url, init) => {
      const response = await f.send(url, init);
      const method = init?.body && JSON.parse(String(init.body)).method;
      if (method === "initialize") starts++;
      if (method === "tools/call" && ++calls === 1) {
        await response.body?.cancel();
        throw new Error("lost response");
      }
      return response;
    },
  });
  try {
    await expect(client.callTool("ping")).rejects.toMatchObject({ retryable: false });
    expect(calls).toBe(1);
    expect((await client.callTool("ping")).isError).not.toBe(true);
    expect(starts).toBe(2);
    expect(calls).toBe(2);
  } finally {
    await client.close();
    await f.server.close();
  }
});

it("a gateway recovers an expired session on discovery without exposing an intermediate catalog", async () => {
  const f = fixture(true);
  let expire = false;
  const gateway = await createMcpGateway({
    name: "live",
    include: "*",
    url: endpoint,
    fetch: async (url, init) => {
      if (expire && init?.body && JSON.parse(String(init.body)).method === "tools/list") {
        expire = false;
        return new Response(null, { status: 404 });
      }
      return f.send(url, init);
    },
  });
  try {
    expect((await gateway.catalog.list(null)).tools).toHaveLength(2);
    expire = true;
    expect((await gateway.catalog.list(null, { refresh: true })).tools).toHaveLength(2);
  } finally {
    await gateway.close();
    await f.server.close();
  }
});

it("a failed initialization notification releases the allocated server session", async () => {
  const f = fixture(true);
  let deletes = 0;
  try {
    await expect(
      createMcpClient({
        url: endpoint,
        fetch: async (url, init) => {
          if (init?.method === "DELETE") deletes++;
          if (init?.body && JSON.parse(String(init.body)).method === "notifications/initialized")
            return new Response(null, { status: 503 });
          return f.send(url, init);
        },
      }),
    ).rejects.toMatchObject({ code: 503 });
    expect(deletes).toBe(1);
    const health = await f.server.fetch(new Request("http://127.0.0.1/healthz"));
    expect(await health.json()).toMatchObject({ activeSessions: 0 });
  } finally {
    await f.server.close();
  }
});

it("the client shares all schema pages across pool slots and rejects repeated cursors", async () => {
  const f = fixture();
  let initialize = 0,
    pages = 0,
    repeat = false;
  const client = await createMcpClient({
    url: endpoint,
    poolSize: 2,
    timeoutMs: 150,
    fetch: async (url, init) => {
      if (!init?.body) return f.send(url, init);
      const { method, params, id } = JSON.parse(String(init.body));
      if (method === "initialize") initialize++;
      if (method !== "tools/list") return f.send(url, init);
      pages++;
      if (pages === 1) await Bun.sleep(210);
      const name = params.cursor ? "slow" : "ping";
      const tool = {
        name,
        inputSchema: { type: "object" },
        outputSchema: { type: "object", required: ["missing"] },
      };
      return Response.json({
        id,
        jsonrpc: "2.0",
        result: { tools: [tool], nextCursor: !params.cursor || repeat ? "next" : undefined },
      });
    },
  });
  try {
    const [tools, other] = await Promise.all([
      client.listTools({ timeoutMs: 1000 }),
      client.listTools({ timeoutMs: 1000 }),
    ]);
    expect(tools.map((t) => t.name)).toEqual(["ping", "slow"]);
    expect(other).toEqual(tools);
    expect(pages).toBe(2);
    const both = await Promise.allSettled([client.callTool("ping"), client.callTool("ping")]);
    for (const value of both)
      expect(value).toMatchObject({
        status: "rejected",
        reason: { subtype: "mcp_protocol_error" },
      });
    expect(initialize).toBe(2);
    expect((await client.listToolsPage()).nextCursor).toBe("next");
    repeat = true;
    await expect(client.listTools({ refresh: true })).rejects.toMatchObject({
      subtype: "invalid_mcp_pagination",
    });
  } finally {
    await client.close();
    await f.server.close();
  }
});

it("a timed-out client releases capacity and transport work", async () => {
  const f = fixture();
  const client = await createMcpClient({ url: endpoint, maxConcurrentRequests: 1, fetch: f.send });
  try {
    const first = client.callTool("slow", {}, { timeoutMs: 120 });
    await f.entered.promise;
    await expect(client.callTool("ping")).rejects.toMatchObject({ subtype: "capacity_exceeded" });
    await expect(first).rejects.toMatchObject({ subtype: "execution_timeout" });
    await f.aborted.promise;
    expect((await client.callTool("ping")).isError).not.toBe(true);
  } finally {
    f.finish.resolve();
    await client.close();
    await f.server.close();
  }
});

it("Bearer and SDK OAuth providers bind the caller to each tool and resource", async () => {
  const server = createHttpMcpHandler({
    ...app,
    runtime: createRuntime({
      tools: [
        defineTool({ name: "subject", run: (ctx) => ({ data: { subject: ctx.auth?.subject } }) }),
      ],
    }),
    resources: [
      {
        name: "private",
        uri: "docs://private",
        visible: (ctx) => ctx.auth?.subject === "alice",
        read: (ctx) => ctx.auth!.subject,
      },
    ],
    oauth: {
      resource: endpoint,
      authorizationServers: ["https://issuer.example"],
      verifyBearer: async (token) => ({ subject: token, token }),
    },
  });
  const fetch = (url: string | URL, init?: RequestInit) =>
    server.fetch(new Request(String(url), init));
  try {
    await expect(createMcpClient({ url: endpoint, fetch })).rejects.toMatchObject({ code: 401 });
    const first = await createMcpClient({ url: endpoint, fetch, bearerToken: "alice" });
    const second = await createMcpClient({
      url: endpoint,
      fetch,
      authProvider: {
        redirectUrl: undefined,
        clientMetadata: { redirect_uris: [] },
        clientInformation: () => ({ client_id: "sample" }),
        tokens: () => ({ access_token: "bob", token_type: "Bearer" }),
        saveTokens() {},
        saveCodeVerifier() {},
        codeVerifier: () => "",
        redirectToAuthorization() {
          throw Error("Unexpected login");
        },
      },
    });
    try {
      for (const [who, c] of [
        ["alice", first],
        ["bob", second],
      ] as const) {
        expect((await c.callTool("subject")).structuredContent).toMatchObject({
          data: { subject: who },
        });
        expect(await c.listResources()).toHaveLength(who === "alice" ? 1 : 0);
      }
      await expect(second.readResource("docs://private")).rejects.toMatchObject({
        subtype: "mcp_protocol_error",
      });
    } finally {
      await first.close();
      await second.close();
    }
  } finally {
    await server.close();
  }
});

it("coalesced discovery keeps independent deadlines and tolerates failing trace observers", async () => {
  const f = fixture();
  let pages = 0;
  const client = await createMcpClient({
    url: endpoint,
    onTrace: async () => {
      throw new Error("observer stopped");
    },
    fetch: async (url, init) => {
      if (init?.body && JSON.parse(String(init.body)).method === "tools/list") {
        pages++;
        await Bun.sleep(80);
      }
      return f.send(url, init);
    },
  });
  try {
    const [short, long] = await Promise.allSettled([
      client.listTools({ timeoutMs: 25 }),
      client.listTools({ timeoutMs: 1000 }),
    ]);
    expect(short).toMatchObject({ status: "rejected", reason: { subtype: "execution_timeout" } });
    expect(long.status).toBe("fulfilled");
    expect(pages).toBe(1);
  } finally {
    await client.close();
    await f.server.close();
  }
});

it("replacing a disconnected session leaves its other requests running until they finish", async () => {
  const f = fixture(true);
  let lose = true,
    starts = 0;
  const client = await createMcpClient({
    url: endpoint,
    fetch: async (url, init) => {
      const body = init?.body && JSON.parse(String(init.body));
      if (body?.method === "initialize") starts++;
      const response = await f.send(url, init);
      if (lose && body?.params?.name === "ping") {
        lose = false;
        await response.body?.cancel();
        throw new Error("lost response");
      }
      return response;
    },
  });
  try {
    const other = Promise.allSettled([client.callTool("slow")]);
    await f.entered.promise;
    await expect(client.callTool("ping")).rejects.toMatchObject({ retryable: false });
    expect((await client.callTool("ping")).isError).not.toBe(true);
    expect(starts).toBe(2);
    f.finish.resolve();
    expect((await other)[0]).toMatchObject({
      status: "fulfilled",
      value: { structuredContent: { data: { done: true } } },
    });
    const health = await f.server.fetch(new Request("http://127.0.0.1/healthz"));
    expect(await health.json()).toMatchObject({ activeSessions: 1 });
  } finally {
    f.finish.resolve();
    await client.close();
    await f.server.close();
  }
});

it("the live HTTP pool propagates aborts and the next request reuses capacity", async () => {
  const f = fixture();
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: f.server.fetch });
  const client = await createMcpClient({
    url: new URL("/mcp", listener.url),
    maxConcurrentRequests: 1,
  });
  try {
    const stop = new AbortController();
    const pending = client.callTool("slow", {}, { signal: stop.signal });
    await f.entered.promise;
    stop.abort();
    await expect(pending).rejects.toMatchObject({ subtype: "cancelled" });
    expect(
      await Promise.race([f.aborted.promise.then(() => true), Bun.sleep(600).then(() => false)]),
    ).toBe(true);
    f.finish.resolve();
    expect((await client.callTool("ping")).isError).not.toBe(true);
  } finally {
    f.finish.resolve();
    await client.close();
    await listener.stop(true);
    await f.server.close();
  }
});

it("reconnecting on any discovery page installs exactly the successful attempt's output schemas", async () => {
  for (const failOn of [0, 1, 2]) {
    const f = fixture(true);
    let pages = 0;
    const client = await createMcpClient({
      url: endpoint,
      fetch: async (url, init) => {
        const msg = init?.body && JSON.parse(String(init.body));
        if (msg?.method !== "tools/list") return f.send(url, init);
        if (++pages === failOn) return new Response(null, { status: 404 });
        const next = msg.params.cursor;
        const tool = {
          name: next ? "second" : "ping",
          inputSchema: { type: "object" },
          outputSchema: { type: "object", required: ["missing"] },
        };
        return Response.json({
          id: msg.id,
          jsonrpc: "2.0",
          result: { tools: [tool], nextCursor: next ? undefined : "more" },
        });
      },
    });
    try {
      const tools = await client.listTools({ refresh: true });
      expect(tools.map((t) => t.name)).toEqual(["ping", "second"]);
      await expect(client.callTool("ping")).rejects.toMatchObject({
        subtype: "mcp_protocol_error",
      });
      expect(await client.listTools()).toEqual(tools);
      expect(pages).toBe(2 + failOn);
    } finally {
      await client.close();
      await f.server.close();
    }
  }
});

it("late full and partial tool lists cannot replace a newer schema after invalidation", async () => {
  for (const partial of [true, false]) {
    const f = fixture();
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let requests = 0;
    const client = await createMcpClient({
      url: endpoint,
      fetch: async (url, init) => {
        const msg = init?.body && JSON.parse(String(init.body));
        if (msg?.method !== "tools/list") return f.send(url, init);
        const late = ++requests === 1;
        if (late) {
          arrived.resolve();
          await release.promise;
        }
        const tool = {
          name: "ping",
          inputSchema: { type: "object" },
          outputSchema: { type: "object", required: [late ? "data" : "missing"] },
        };
        return Response.json({ id: msg.id, jsonrpc: "2.0", result: { tools: [tool] } });
      },
    });
    try {
      const first = partial ? client.listToolsPage() : client.listTools();
      await arrived.promise;
      client.invalidate();
      const fresh = await client.listTools();
      release.resolve();
      await first;
      await expect(client.callTool("ping")).rejects.toMatchObject({
        subtype: "mcp_protocol_error",
      });
      expect(await client.listTools()).toEqual(fresh);
      expect(requests).toBe(2);
    } finally {
      release.resolve();
      await client.close();
      await f.server.close();
    }
  }
});

it("a page over the item bound leaves all previously advertised output checks in place", async () => {
  for (const cursor of [undefined, "next"]) {
    const f = fixture();
    let pages = 0;
    const client = await createMcpClient({
      url: endpoint,
      maxItems: 1,
      fetch: async (url, init) => {
        const msg = init?.body && JSON.parse(String(init.body));
        if (msg?.method !== "tools/list") return f.send(url, init);
        const valid = ++pages === 1;
        const inputSchema = { type: "object" };
        const tool = {
          name: "ping",
          inputSchema,
          outputSchema: { type: "object", required: [valid ? "missing" : "data"] },
        };
        const tools = valid ? [tool] : [tool, { name: "another", inputSchema }];
        return Response.json({ id: msg.id, jsonrpc: "2.0", result: { tools } });
      },
    });
    try {
      await client.listTools();
      await expect(client.listToolsPage(cursor)).rejects.toMatchObject({
        subtype: "invalid_mcp_pagination",
      });
      await expect(client.callTool("ping")).rejects.toMatchObject({
        subtype: "mcp_protocol_error",
      });
      expect(await client.listTools()).toHaveLength(1);
      expect(pages).toBe(2);
    } finally {
      await client.close();
      await f.server.close();
    }
  }
});

it("manual pages retain checks for unseen tools until a complete replacement arrives", async () => {
  for (const check of ["schema", "task"]) {
    const f = fixture();
    let mode = "full",
      calls = 0;
    const inputSchema = { type: "object" };
    const head = { name: "first", inputSchema };
    const tail = {
      name: "ping",
      inputSchema,
      ...(check === "task"
        ? { execution: { taskSupport: "required" } }
        : { outputSchema: { type: "object", required: ["missing"] } }),
    };
    const client = await createMcpClient({
      url: endpoint,
      maxItems: 2,
      fetch: async (url, init) => {
        const msg = init?.body && JSON.parse(String(init.body));
        if (msg?.method === "tools/call") calls++;
        if (msg?.method !== "tools/list") return f.send(url, init);
        const tools =
          mode === "full"
            ? [head, tail]
            : mode === "head"
              ? [head]
              : mode === "duplicate"
                ? [head]
                : [{ name: "other", inputSchema }];
        return Response.json({
          id: msg.id,
          jsonrpc: "2.0",
          result: { tools, nextCursor: mode === "head" ? "more" : undefined },
        });
      },
    });
    const checked = () =>
      expect(client.callTool("ping")).rejects.toMatchObject({
        subtype: check === "task" ? "invalid_argument" : "mcp_protocol_error",
      });
    try {
      await client.listTools();
      await checked();
      mode = "head";
      const first = await client.listToolsPage();
      await checked();
      mode = "duplicate";
      await expect(client.listToolsPage(first.nextCursor)).rejects.toMatchObject({
        subtype: "duplicate_tool",
      });
      await checked();
      expect(calls).toBe(check === "task" ? 0 : 3);
      mode = "end";
      await client.listToolsPage(first.nextCursor);
      expect(await client.callTool("ping")).toMatchObject({
        structuredContent: { data: { ok: true } },
      });
    } finally {
      await client.close();
      await f.server.close();
    }
  }
});

it("duplicate names never replace published schemas via either listing API", async () => {
  for (const manual of [true, false]) {
    const f = fixture();
    let duplicate = false;
    const client = await createMcpClient({
      url: endpoint,
      fetch: async (url, init) => {
        const msg = init?.body && JSON.parse(String(init.body));
        if (msg?.method !== "tools/list") return f.send(url, init);
        const tool = { name: "ping", inputSchema: { type: "object" } };
        const tools = duplicate
          ? [tool, tool]
          : [{ ...tool, outputSchema: { type: "object", required: ["missing"] } }];
        return Response.json({ id: msg.id, jsonrpc: "2.0", result: { tools } });
      },
    });
    try {
      await client.listTools();
      duplicate = true;
      await expect(
        manual ? client.listToolsPage() : client.listTools({ refresh: true }),
      ).rejects.toMatchObject({ subtype: "duplicate_tool" });
      await expect(client.callTool("ping")).rejects.toMatchObject({
        subtype: "mcp_protocol_error",
      });
    } finally {
      await client.close();
      await f.server.close();
    }
  }
});

it("a gateway revalidates a borrowed client's cached miss exactly once, even on its first lookup", async () => {
  for (const entry of ["runtime", "provider", "static"])
    for (const cacheTtlMs of [0, 30000]) {
      const f = fixture();
      let reads = 0;
      const client = await createMcpClient({
        url: endpoint,
        cacheTtlMs,
        fetch: async (url, init) => {
          const msg = init?.body && JSON.parse(String(init.body));
          if (msg?.method !== "tools/list") return f.send(url, init);
          const tools = ++reads === 1 ? [] : [{ name: "ping", inputSchema: { type: "object" } }];
          return Response.json({ id: msg.id, jsonrpc: "2.0", result: { tools } });
        },
      });
      const gateway = await createMcpGateway({
        name: "up",
        client,
        include: "*",
        readOnly: ["ping"],
      });
      const rt = createRuntime(gateway);
      try {
        await client.listTools();
        if (entry === "runtime") {
          expect(await rt.invoke({ tool: "up.ping" })).toMatchObject({
            ok: true,
            data: { data: { ok: true } },
          });
        } else if (entry === "provider") {
          expect((await gateway.catalog.get("up.ping", null))?.name).toBe("up.ping");
        } else {
          const tools = await fromMCP({ name: "up", client, include: ["ping"] });
          try {
            expect(tools.map((t) => t.descriptor.name)).toEqual(["up.ping"]);
          } finally {
            await tools.close();
          }
        }
        expect(reads).toBe(2);
        for (let i = 1; i <= 3; i++) {
          expect(await rt.describeTool("up.absent")).toBeNull();
          expect(reads).toBe(2 + i);
        }
        await gateway.catalog.invalidate?.();
        expect((await gateway.catalog.search("ping", null)).map((t) => t.name)).toEqual([
          "up.ping",
        ]);
        expect(reads).toBe(6);
      } finally {
        await gateway.close();
        await client.close();
        await f.server.close();
      }
    }
});

it("standalone cursors add checks without evicting other tools, and invalid continuations publish nothing", async () => {
  for (const prefix of [false, true]) {
    const f = fixture();
    const client = await createMcpClient({
      url: endpoint,
      maxItems: 2,
      fetch: async (url, init) => {
        const msg = init?.body && JSON.parse(String(init.body));
        if (msg?.method !== "tools/list") return f.send(url, init);
        const cursor = msg.params?.cursor;
        const name = cursor === "again" ? "ping" : (cursor ?? "ping");
        const tool = {
          name,
          inputSchema: { type: "object" },
          outputSchema: { type: "object", required: [cursor === "again" ? "data" : "missing"] },
        };
        return Response.json({
          id: msg.id,
          jsonrpc: "2.0",
          result: {
            tools: [tool],
            nextCursor: !cursor && prefix ? "more" : cursor === "again" ? cursor : undefined,
          },
        });
      },
    });
    try {
      if (prefix) await client.listToolsPage();
      else await client.listTools();
      const page = await client.listToolsPage("slow");
      delete page.tools[0]!.outputSchema;
      f.finish.resolve();
      for (const cursor of ["again", "extra"]) {
        await expect(client.listToolsPage(cursor)).rejects.toMatchObject({
          subtype: "invalid_mcp_pagination",
        });
        for (const name of ["ping", "slow"])
          await expect(client.callTool(name)).rejects.toMatchObject({
            subtype: "mcp_protocol_error",
          });
      }
    } finally {
      f.finish.resolve();
      await client.close();
      await f.server.close();
    }
  }
});
