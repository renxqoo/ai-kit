import { expect, it } from "bun:test";
import {
  ApiError,
  AuthenticationError,
  NetworkError,
  PolicyError,
  createHttpCatalog,
  createRuntime,
  defineService,
  defineTool,
  type ToolPolicy,
} from "../../index.js";
import { forAll } from "../pbt.js";

const baseUrl = "https://gateway.example";

it("failed catalog invalidation never replaces the tool error or skips its hooks", async () => {
  for (const failure of ["sync", "async", "getter"]) {
    const events: string[] = [];
    const error =
      failure === "getter"
        ? new ApiError({
            subtype: "missing",
            message: "Missing",
            details: {
              get catalogOutdated(): boolean {
                throw new Error("detail unavailable");
              },
            },
          })
        : new PolicyError({ subtype: "tool_disabled", message: "Disabled" });
    const runtime = createRuntime({
      catalog: {
        ...createHttpCatalog({
          baseUrl,
          fetch: async () =>
            Response.json({ version: "1", tools: [{ name: "read", policy: { mode: "read" } }] }),
        }),
        invalidate() {
          events.push("invalidate");
          if (failure === "sync") throw new Error("store unavailable");
          return Promise.reject(new Error("store unavailable"));
        },
      },
      invoker: {
        async invoke() {
          throw error;
        },
      },
      plugins: [
        {
          name: "observe",
          onError(error) {
            events.push(error.subtype);
          },
          onSettled(record) {
            events.push(record.ok ? "success" : "failure");
          },
        },
      ],
    });
    const result = await runtime.invoke({ tool: "read" });
    expect(!result.ok && result.error).toBe(error);
    expect(events).toEqual(
      failure === "getter" ? ["missing", "failure"] : ["invalidate", "tool_disabled", "failure"],
    );
  }
});

it("a pre-resolved local name always uses the installed schema and never falls through to remote", async () => {
  const tool = "find";
  const previous = defineTool({ name: tool, run: () => ({ data: null }) });
  const calls: string[] = [];
  const current = defineService({
    operations: [
      {
        name: tool,
        inputSchema: {
          type: "object",
          required: ["query"],
          properties: { query: { type: "string" } },
        },
        policy: { mode: "read" },
      },
    ],
    invoke(_, input) {
      calls.push("local");
      return { data: input };
    },
  });
  for (const installed of [false, true]) {
    const runtime = createRuntime({
      tools: installed ? current : [],
      invoker: {
        async invoke() {
          calls.push("remote");
          return { data: null };
        },
      },
    });
    for (const descriptor of [
      undefined,
      previous.descriptor,
      structuredClone(previous.descriptor),
    ]) {
      for (const input of [{}, { query: 1 }, { query: "word" }]) {
        calls.length = 0;
        const result = await runtime.invoke({ tool, descriptor, input });
        const valid = installed && typeof input.query === "string";
        expect(calls).toEqual(valid ? ["local"] : []);
        if (valid) expect(result).toMatchObject({ ok: true, data: input });
        else
          expect(result).toMatchObject({
            ok: false,
            error: { subtype: installed ? "invalid_argument" : "tool_not_found" },
          });
      }
    }
  }
});

it("write handlers and HTTP requests see one normalized key and previews see none", async () => {
  const sent: (string | null)[] = [];
  const runtime = createRuntime({
    baseUrl,
    fetch: async (_, init) => {
      sent.push(new Headers(init?.headers).get("idempotency-key"));
      return Response.json({});
    },
    tools: [
      defineTool({
        name: "write",
        policy: { mode: "write", dryRun: true, idempotency: "optional" },
        dryRunPreview: (ctx) => ({ data: { key: ctx.idempotencyKey ?? null } }),
        async run(ctx) {
          await ctx.http.post("/write", {});
          return { data: { key: ctx.idempotencyKey ?? null } };
        },
      }),
    ],
  });
  for (const idempotencyKey of [" key", "key  ", " k e y ", "key", undefined]) {
    for (const dryRun of [true, false]) {
      sent.length = 0;
      const result = await runtime.invoke({ tool: "write", idempotencyKey, dryRun });
      const key = dryRun ? null : (idempotencyKey?.trim() ?? null);
      expect(result).toMatchObject({ ok: true, data: { key } });
      expect(sent).toEqual(dryRun ? [] : [key]);
    }
  }
});

it("offline discovery and dispatch agree and retain the original failure on a miss", async () => {
  const errors = [
    new AuthenticationError({ subtype: "unauthenticated", message: "logged out" }),
    new NetworkError({ subtype: "connection_error", message: "offline" }),
    new NetworkError({ subtype: "cancelled", message: "cancelled" }),
    new PolicyError({ subtype: "policy_denied", message: "disabled" }),
  ];
  for (const [index, error] of errors.entries()) {
    const runtime = createRuntime({
      auth: {
        mode: "local",
        resolve: async () => {
          throw error;
        },
      },
      catalog: createHttpCatalog({
        baseUrl,
        fetch: async () => {
          throw new Error("unexpected");
        },
      }),
      tools: [true, false].map((requireAuth) =>
        defineTool({
          name: requireAuth ? "online" : "local",
          requireAuth,
          description: "ping",
          run: () => ({ data: { requireAuth } }),
        }),
      ),
    });
    await expect(runtime.listTools()).rejects.toBe(error);
    await expect(runtime.listTools(undefined, { allowOffline: true, refresh: true })).rejects.toBe(
      error,
    );
    const listing = runtime.listTools(undefined, { allowOffline: true });
    if (index < 2) {
      const listed = await listing;
      expect(listed.offlineError).toBe(error);
      expect(listed.tools.map((t) => t.name)).toEqual(["local"]);
      expect(listed.fromCache).toBe(false);
      expect(await runtime.invoke({ tool: "local" })).toMatchObject({
        ok: true,
        data: { requireAuth: false },
      });
    } else {
      await expect(listing).rejects.toBe(error);
    }
    expect(await runtime.invoke({ tool: "online" })).toMatchObject({ ok: false, error });
  }
});

it("write policy truth table governs both results and observable execution", async () => {
  const bit = [false, true] as const;
  for (const confirmation of bit)
    for (const idempotency of bit)
      for (const preview of bit) {
        const policy: ToolPolicy = {
          mode: "write",
          confirmation: confirmation ? "required" : "none",
          idempotency: idempotency ? "required" : "optional",
          dryRun: preview,
        };
        const calls: string[] = [];
        const runtime = createRuntime({
          tools: [
            defineTool({
              name: "change",
              description: "change",
              policy,
              run: () => {
                calls.push("commit");
                return { data: null };
              },
              dryRunPreview: () => {
                calls.push("preview");
                return { data: null };
              },
            }),
          ],
        });
        for (const dryRun of bit)
          for (const confirmed of bit)
            for (const key of [undefined, "key", "", "   ", "bad\tkey"]) {
              calls.length = 0;
              const result = await runtime.invoke({
                tool: "change",
                dryRun,
                confirmed,
                idempotencyKey: key,
              });
              const permitted = dryRun
                ? preview
                : (!confirmation || confirmed) &&
                  (key === "key" || (key === undefined && !idempotency));
              expect(result.ok).toBe(permitted);
              expect(calls).toEqual(permitted ? [dryRun ? "preview" : "commit"] : []);
              if (!result.ok) {
                expect(result.error.category).toBe(
                  dryRun ? "policy" : confirmation && !confirmed ? "confirmation" : "validation",
                );
              }
            }
      }
});

it("a warm catalog miss refreshes at most once, a cold miss never repeats, and remote overrides local", async () => {
  await forAll({ runs: 20, seed: 1411 }, async (rng) => {
    const name = "task." + rng.string("abcdef", 1, 10);
    const warm = rng.bool();
    const present = rng.bool();
    let reads = 0;
    const runtime = createRuntime({
      tools: [defineTool({ name, description: "local", run: () => ({ data: { local: true } }) })],
      catalog: createHttpCatalog({
        baseUrl,
        fetch: async () => {
          reads++;
          return Response.json({
            version: String(reads),
            tools: [{ name, description: "remote", policy: { mode: "read" } }],
          });
        },
      }),
      invoker: { invoke: async () => ({ data: { local: false } }) },
    });
    if (warm) await runtime.listTools();
    const res = await runtime.invoke({ tool: present ? name : "missing" });
    expect(res.ok).toBe(present);
    if (res.ok) expect(res.data).toEqual({ local: false });
    else expect(res.error.subtype).toBe("tool_not_found");
    expect(reads).toBe(warm && !present ? 2 : 1);
    expect((await runtime.describeTool(name))?.source).toBe("remote");
  });
});

it("R11: describe and invoke revalidate a cached miss once and never repeat a cold or forced miss", async () => {
  for (const action of ["describe", "describe-force", "invoke"]) {
    for (const warm of [true, false]) {
      for (const present of [true, false]) {
        let reads = 0;
        let tools: { name: string; policy: ToolPolicy }[] = [];
        const runtime = createRuntime({
          catalog: createHttpCatalog({
            baseUrl,
            fetch: async () => Response.json({ version: String(++reads), tools }),
          }),
          invoker: {
            async invoke(tool) {
              return { data: { name: tool.name } };
            },
          },
        });
        if (warm) await runtime.listTools();
        if (present) tools = [{ name: "added", policy: { mode: "read" } }];
        if (action === "invoke") {
          const result = await runtime.invoke({ tool: "added" });
          if (present) expect(result).toMatchObject({ ok: true, data: { name: "added" } });
          else expect(result).toMatchObject({ ok: false, error: { subtype: "tool_not_found" } });
        } else {
          const found = await runtime.describeTool("added", undefined, {
            refresh: action === "describe-force",
          });
          expect(found?.name ?? null).toBe(present ? "added" : null);
        }
        expect(reads).toBe(Number(warm) + 1);
      }
    }
  }
});

it("P5: a failed revalidation serves known tools but never retries a stale miss or hides its cause", async () => {
  for (const status of [429, 500, 503]) {
    for (const action of ["describe", "invoke", "known"]) {
      let reads = 0;
      let refreshes = 0;
      const identity = { subject: "demo", token: "" };
      const runtime = createRuntime({
        auth: {
          mode: "local",
          resolve: async () => identity,
          refresh: async () => {
            refreshes++;
            return identity;
          },
        },
        catalog: createHttpCatalog({
          baseUrl,
          ttlMs: 0,
          fetch: async () => {
            if (++reads === 1)
              return Response.json({
                version: "1",
                tools: [{ name: "known", policy: { mode: "read" } }],
              });
            return new Response(null, { status: reads % 2 === 0 ? 401 : status });
          },
        }),
        invoker: {
          async invoke() {
            return { data: { known: true } };
          },
        },
      });
      await runtime.listTools();
      if (action === "describe") {
        await expect(runtime.describeTool("missing")).rejects.toMatchObject({ code: status });
      } else if (action === "invoke") {
        expect(await runtime.invoke({ tool: "missing" })).toMatchObject({
          ok: false,
          error: { code: status },
        });
      } else {
        expect(await runtime.invoke({ tool: "known" })).toMatchObject({
          ok: true,
          data: { known: true },
        });
      }
      expect([reads, refreshes]).toEqual([3, 1]);
    }
  }
});

it("invalid JavaScript control values never reach a handler or its preview", async () => {
  let executions = 0;
  const record = () => {
    executions++;
    return { data: null };
  };
  const runtime = createRuntime({
    tools: [
      defineTool({
        name: "change",
        description: "change",
        policy: { mode: "write", dryRun: true, confirmation: "required" },
        run: record,
        dryRunPreview: record,
      }),
    ],
  });
  for (const field of ["confirmed", "dryRun", "idempotencyKey", "input"]) {
    for (const value of [null, true, "false", 0, 1, [], {}]) {
      if (field === "input" && value && typeof value === "object" && !Array.isArray(value))
        continue;
      if (field === "idempotencyKey" && typeof value === "string") continue;
      if ((field === "confirmed" || field === "dryRun") && typeof value === "boolean") continue;
      const result = await runtime.invoke({ tool: "change", confirmed: true, [field]: value });
      expect(result).toMatchObject({ ok: false, error: { category: "validation" } });
      expect(executions).toBe(0);
    }
  }
});

it("REST sends every non-path filter exactly once, preserves raw data siblings and rejects a GET body", async () => {
  await forAll({ runs: 35, seed: 1412 }, async (rng, i) => {
    const method = (["GET", "DELETE", "PATCH", "POST", "PUT"] as const)[i % 5]!;
    const payload = i % 2 ? "query" : "body";
    const order = {
      id: rng.int(1, 999),
      status: rng.pick(["paid", "open"]),
      limit: rng.int(1, 50),
    };
    const body = { data: "reference", id: order.id, meta: { count: 4 } };
    const sent: { url: URL; body: unknown }[] = [];
    const runtime = createRuntime({
      baseUrl,
      catalog: createHttpCatalog({
        baseUrl,
        fetch: async () =>
          Response.json({
            version: "v1",
            tools: [
              {
                name: "orders.item",
                policy: { mode: method === "GET" ? "read" : "write" },
                http: { method, path: "/orders/{id}", payload },
              },
            ],
          }),
      }),
      fetch: async (url, init) => {
        sent.push({
          url: new URL(String(url)),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json(body);
      },
    });
    const res = await runtime.invoke({ tool: "orders.item", input: order });
    if (method === "GET" && payload === "body") {
      expect(res).toMatchObject({ ok: false, error: { subtype: "invalid_catalog_response" } });
      expect(sent).toHaveLength(0);
    } else {
      expect(res).toMatchObject({ ok: true, data: body });
      expect(sent).toHaveLength(1);
      const request = sent[0]!;
      expect(request.url.pathname).toBe("/orders/" + order.id);
      const fields = { status: order.status, limit: order.limit };
      expect(request.body).toEqual(payload === "body" ? fields : undefined);
      expect([...request.url.searchParams.entries()].sort()).toEqual(
        payload === "query"
          ? [
              ["limit", String(order.limit)],
              ["status", order.status],
            ]
          : [],
      );
    }
  });
});

it("only 401 may replay an opted-in write, at most once, with hooks observing both attempts", async () => {
  for (const code of [undefined, 400, 401, 403, 503]) {
    for (const succeedsOnRetry of [false, true]) {
      let refreshes = 0;
      const attempts: string[] = [];
      const events: string[] = [];
      const runtime = createRuntime({
        auth: {
          mode: "local",
          resolve: async () => ({ subject: "u", token: "first" }),
          refresh: async () => {
            refreshes++;
            return { subject: "u", token: "second" };
          },
        },
        tools: [
          defineTool({
            name: "update",
            description: "update",
            policy: { mode: "write", idempotency: "required", retryOn401: true },
            run(ctx) {
              attempts.push(ctx.auth!.token);
              if (attempts.length > 1 && succeedsOnRetry) return { data: null };
              throw new AuthenticationError({ code, message: "failed", subtype: "login_required" });
            },
          }),
        ],
        plugins: [
          {
            name: "record",
            beforeInvoke(e) {
              events.push("start:" + e.auth?.token);
            },
            afterInvoke(_, e) {
              events.push("success:" + e.auth?.token);
            },
            onError(_, e) {
              events.push("error:" + e.auth?.token);
            },
          },
        ],
      });
      const result = await runtime.invoke({ tool: "update", idempotencyKey: "key" });
      const success = code === 401 && succeedsOnRetry;
      expect(attempts).toEqual(code === 401 ? ["first", "second"] : ["first"]);
      expect(refreshes).toBe(Number(code === 401));
      expect(result.ok).toBe(success);
      expect(events).toEqual([
        ...attempts.map((token) => "start:" + token),
        (success ? "success:" : "error:") + attempts.at(-1),
      ]);
    }
  }
});

it("cancelling before dispatch prevents both local and custom remote execution", async () => {
  for (const local of [false, true]) {
    const controller = new AbortController();
    let calls = 0;
    async function run() {
      calls++;
      return { data: null };
    }
    const runtime = createRuntime({
      tools: local ? [defineTool({ name: "query", description: "query", run })] : [],
      catalog: local
        ? undefined
        : createHttpCatalog({
            baseUrl,
            fetch: async () =>
              Response.json({ version: "1", tools: [{ name: "query", policy: { mode: "read" } }] }),
          }),
      invoker: { invoke: run },
      plugins: [
        {
          name: "cancel",
          beforeInvoke() {
            controller.abort();
          },
        },
      ],
    });
    const result = await runtime.invoke({ tool: "query", signal: controller.signal });
    expect(result).toMatchObject({ ok: false, error: { subtype: "cancelled" } });
    expect(calls).toBe(0);
  }
});

it("gateway outages preserve the resolved identity of offline-capable tools in every dispatch path", async () => {
  for (const status of [0, 500, 502, 503, 504]) {
    const ping = defineTool({
      name: "ping",
      description: "ping",
      requireAuth: false,
      run: (ctx) => ({ data: { name: ctx.auth?.name ?? null } }),
    });
    const runtime = createRuntime({
      auth: { mode: "local", resolve: async () => ({ subject: "u", name: "Alice", token: "t" }) },
      tools: [ping],
      catalog: createHttpCatalog({
        baseUrl,
        fetch: async () => {
          if (!status) throw new Error("offline");
          return new Response("unavailable", { status });
        },
      }),
    });
    expect((await runtime.listTools(undefined, { allowOffline: true })).tools).toEqual([
      ping.descriptor,
    ]);
    expect(await runtime.describeTool("ping")).toEqual(ping.descriptor);
    for (const descriptor of [undefined, ping.descriptor]) {
      expect(await runtime.invoke({ tool: "ping", descriptor })).toMatchObject({
        ok: true,
        data: { name: "Alice" },
      });
    }
  }
});

it("R7/R12: gateway previews omit the idempotency header and REST previews issue no mutation", async () => {
  await forAll({ runs: 24, seed: 1415 }, async (rng, i) => {
    const method = (["POST", "DELETE", "PUT", "PATCH"] as const)[i % 4]!;
    const header = i % 3 === 0 ? "Idempotency-Key" : "X-Order-Key";
    const input = { id: "order-" + rng.string("abcdef", 3, 8), count: rng.int(1, 99) };
    const key = "retry-" + i;
    const calls: Headers[] = [];
    const catalog = createHttpCatalog({
      baseUrl,
      fetch: async () =>
        Response.json({
          version: "v1",
          tools: ["rpc", "rest"].map((name) => ({
            name,
            policy: {
              mode: "write",
              dryRun: true,
              idempotency: "required",
              idempotencyHeader: header,
              sensitiveFields: ["/id"],
            },
            ...(name === "rest" ? { http: { method, path: "/orders/{id}" } } : {}),
          })),
        }),
    });
    const runtime = createRuntime({
      baseUrl,
      catalog,
      fetch: async (_url, init) => {
        calls.push(new Headers(init?.headers));
        return Response.json({ data: {} });
      },
    });
    const preview = await runtime.invoke({
      tool: "rest",
      input,
      idempotencyKey: key,
      dryRun: true,
    });
    expect(preview).toMatchObject({
      ok: true,
      meta: { dryRun: true },
      data: { preview: { path: "/orders/[REDACTED]", method } },
    });
    expect(calls).toHaveLength(0);
    for (const tool of ["rpc", "rest"]) {
      if (tool === "rpc") {
        const rpc = await runtime.invoke({ tool, input, idempotencyKey: key, dryRun: true });
        expect(rpc.ok).toBe(true);
        expect(calls.at(-1)?.get(header)).toBeNull();
        expect(calls.at(-1)?.get("x-dry-run")).toBe("true");
      }
      const done = await runtime.invoke({ tool, input, idempotencyKey: key });
      expect(done.ok).toBe(true);
      expect(calls.at(-1)?.get(header)).toBe(key);
      expect(calls.at(-1)?.get("x-dry-run")).toBeNull();
    }
    expect(calls).toHaveLength(3);
  });
});

it("an HTTP catalog supplies gateway defaults while explicit invocation settings win", async () => {
  await forAll({ runs: 12 }, async (rng, i) => {
    const gateway = baseUrl + "/v" + i;
    const calls: string[] = [];
    const transport = (label: string) => async (url: string | URL | Request) => {
      calls.push(label + " " + url);
      return Response.json(
        String(url).endsWith("/v1/tools")
          ? { version: "1", tools: [{ name: "ping", policy: { mode: "read" } }] }
          : { data: { ok: true } },
      );
    };
    const override = rng.bool();
    const runtime = createRuntime({
      catalog: createHttpCatalog({ baseUrl: gateway + "/", fetch: transport("catalog") }),
      ...(override ? { baseUrl, fetch: transport("runtime") } : {}),
    });
    expect(await runtime.invoke({ tool: "ping" })).toMatchObject({ ok: true, data: { ok: true } });
    expect(calls).toEqual([
      "catalog " + gateway + "/v1/tools",
      (override ? "runtime " + baseUrl : "catalog " + gateway) + "/v1/tools/ping/invoke",
    ]);
  });
});

it("a custom catalog invoker can report progress for the same channels as a local handler", async () => {
  const descriptor = {
    name: "custom",
    description: "Custom client",
    policy: { mode: "read" },
    inputSchema: { type: "object" },
    source: "remote",
  } as const;
  const runtime = createRuntime({
    catalog: {
      async list() {
        return { version: "1", fetchedAt: 1, tools: [descriptor] };
      },
      async get() {
        return descriptor;
      },
      async search() {
        return [descriptor];
      },
    },
    invoker: {
      async invoke(_tool, input, ctx) {
        ctx.onProgress?.({ id: ctx.traceId, state: "running", progress: Number(input.percent) });
        return { data: { channel: ctx.channel } };
      },
    },
  });
  await forAll({ runs: 12 }, async (rng, i) => {
    const traceId = "trace-" + i;
    const channel = rng.pick(["cli", "sdk", "mcp-stdio", "mcp-http"] as const);
    const progress = rng.int(0, 100);
    const seen: unknown[] = [];
    const result = await runtime.invoke({
      tool: "custom",
      input: { percent: progress },
      channel,
      traceId,
      onProgress: (e) => seen.push(e),
    });
    expect(result).toMatchObject({ ok: true, data: { channel } });
    expect(seen).toEqual([{ id: traceId, state: "running", progress }]);
  });
});
