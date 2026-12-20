import { expect, it } from "bun:test";
import { z } from "zod";
import {
  AuthenticationError,
  PolicyError,
  createHttpCatalog,
  createRuntime,
  defineService,
  defineTask,
  defineTool,
  type ToolDescriptor,
  type ToolPolicy,
  type WritePolicy,
} from "../../index.js";

const baseUrl = "https://gateway.example";
const inputSchema = { type: "object" };
const name = "records.save";
const write = { mode: "write", confirmation: "required" } as const;
const replay = { ...write, idempotency: "required", retryOn401: true } as const;
const remote = { name, inputSchema, description: name, policy: write, source: "remote" } as const;
const invalidPolicies = [
  null,
  false,
  [],
  {},
  { mode: "writ" },
  { mode: "read", confirmation: "required" },
  { ...write, confirmation: "require" },
  { mode: "write", confrimation: "required" },
  { ...write, idempotency: true },
  { ...write, idempotencyHeader: "" },
  { ...write, idempotencyHeader: "Authorization" },
  { ...write, dryRun: "true" },
  { ...write, sensitiveFields: "secret" },
  { ...write, sensitiveFields: ["/a", "bad"] },
  { ...write, sensitiveFields: ["/bad~2"] },
  { ...write, sensitiveFields: [null] },
  { ...replay, retryOn401: "true" },
  { ...write, retryOn401: true },
];

it("invalid policies never reach a handler through local authoring or a supplied descriptor", async () => {
  let calls = 0;
  const run = () => {
    calls++;
    return { data: null };
  };
  const runtime = createRuntime({ invoker: { invoke: async () => run() } });
  for (const raw of invalidPolicies) {
    const policy = raw as ToolPolicy;
    expect(() => defineTool({ name, policy, run })).toThrow(/policy/);
    expect(() =>
      defineService({ operations: [{ name, policy, inputSchema }], invoke: run }),
    ).toThrow(/policy/);
    const result = await runtime.invoke({
      tool: name,
      confirmed: true,
      idempotencyKey: "key",
      descriptor: { ...remote, policy },
    });
    expect(result).toMatchObject({ ok: false, error: { subtype: "invalid_policy" } });
  }
  for (const policy of [null, { mode: "read" }]) {
    expect(() =>
      defineTask({
        name,
        policy: policy as WritePolicy,
        input: z.object({}),
        start: () => ({ id: "1", state: "queued" }),
        status: () => ({ id: "1", state: "running" }),
      }),
    ).toThrow(/policy/);
  }
  expect(calls).toBe(0);
});

it("a malformed gateway contract rejects the entire snapshot before caching or dispatch", async () => {
  const invalid = [
    ...[undefined, ...invalidPolicies].map((policy) => ({ ...remote, policy })),
    ...[null, [], false, { type: "string" }].map((inputSchema) => ({ ...remote, inputSchema })),
    { ...remote, policy: { mode: "read" }, http: { method: "DELETE", path: "/records" } },
  ];
  for (const custom of [false, true]) {
    for (const tool of invalid) {
      let fetches = 0;
      let calls = 0;
      const payload = { version: "1", tools: [{ ...remote, name: "other" }, tool] };
      const catalog = createHttpCatalog({
        baseUrl,
        fetch: async () => {
          fetches++;
          return Response.json(payload);
        },
        ...(custom
          ? { parseResponse: () => payload as { version: string; tools: ToolDescriptor[] } }
          : {}),
      });
      const runtime = createRuntime({
        catalog,
        invoker: {
          async invoke() {
            calls++;
            return { data: null };
          },
        },
      });
      await expect(runtime.listTools()).rejects.toMatchObject({
        subtype: "invalid_catalog_response",
      });
      expect(
        await runtime.invoke({ tool: name, confirmed: true, idempotencyKey: "key" }),
      ).toMatchObject({
        ok: false,
        error: { subtype: "invalid_catalog_response" },
      });
      expect([fetches, calls]).toEqual([2, 0]);
    }
  }
});

function expired() {
  return new AuthenticationError({ subtype: "expired", code: 401, message: "expired" });
}
const identity = { subject: "user", token: "old", sessionId: "s" };

it("a write that may have committed is not replayed just because a key or refresh is available", async () => {
  for (const idempotency of [undefined, "optional", "required"] as const) {
    for (const idempotencyKey of [undefined, "same-key"]) {
      let commits = 0;
      let refreshes = 0;
      const runtime = createRuntime({
        auth: {
          mode: "local",
          resolve: async () => identity,
          refresh: async () => {
            refreshes++;
            return { ...identity, token: "new" };
          },
        },
        tools: [
          defineTool({
            name,
            policy: { ...write, idempotency },
            run() {
              commits++;
              throw expired();
            },
          }),
        ],
      });
      const result = await runtime.invoke({ tool: name, confirmed: true, idempotencyKey });
      if (idempotency === "required" && !idempotencyKey) {
        expect(result).toMatchObject({ ok: false, error: { subtype: "missing_idempotency_key" } });
        expect(commits).toBe(0);
      } else {
        expect(result).toMatchObject({
          ok: false,
          error: { code: 401, subtype: "expired", retryable: false },
        });
        expect(commits).toBe(1);
      }
      expect(refreshes).toBe(0);
    }
  }
});

it("a gateway write retries only by opt-in and reuses the same key, input and trace", async () => {
  for (const retryOn401 of [undefined, false, true]) {
    const attempts: unknown[] = [];
    const runtime = createRuntime({
      auth: {
        mode: "local",
        resolve: async () => identity,
        refresh: async () => ({ ...identity, token: "new" }),
      },
      catalog: createHttpCatalog({
        baseUrl,
        fetch: async () =>
          Response.json({
            tools: [
              {
                ...remote,
                policy: { ...replay, retryOn401, idempotencyHeader: "X-Request-Key" },
              },
            ],
          }),
      }),
      fetch: async (_, init) => {
        const headers = new Headers(init?.headers);
        attempts.push([
          headers.get("authorization"),
          headers.get("x-request-key"),
          headers.get("x-trace-id"),
          JSON.parse(String(init?.body)),
        ]);
        return attempts.length === 1
          ? new Response(null, { status: 401 })
          : Response.json({ data: null });
      },
    });
    const request = { tool: name, confirmed: true, input: { id: 7 }, traceId: "test" };
    expect((await runtime.invoke(request)).ok).toBe(false);
    expect(attempts).toHaveLength(0);
    const result = await runtime.invoke({ ...request, idempotencyKey: " abc " });
    expect(result.ok).toBe(retryOn401 === true);
    expect(attempts).toEqual(
      (retryOn401 ? ["old", "new"] : ["old"]).map((token) => [
        "Bearer " + token,
        "abc",
        "test",
        { input: { id: 7 }, dryRun: false },
      ]),
    );
  }
});

it("a refreshed write cannot switch accounts or skip authorization after losing scopes", async () => {
  for (const change of [{ subject: "other" }, { sessionId: "new-session" }, { scopes: [] }]) {
    const checks: string[] = [];
    let calls = 0;
    let settled = 0;
    const runtime = createRuntime({
      auth: {
        mode: "local",
        resolve: async () => ({ ...identity, scopes: ["save"] }),
        refresh: async () => ({ ...identity, token: "new", scopes: ["save"], ...change }),
      },
      tools: [
        defineTool({
          name,
          policy: replay,
          run() {
            calls++;
            throw expired();
          },
        }),
      ],
      plugins: [
        {
          name: "guard",
          beforeInvoke({ auth }) {
            checks.push(auth!.token);
            if (!auth?.scopes?.includes("save"))
              throw new PolicyError({ subtype: "denied", message: "denied" });
          },
          onSettled() {
            settled++;
          },
        },
      ],
    });
    const result = await runtime.invoke({ tool: name, confirmed: true, idempotencyKey: "abc" });
    expect(result).toMatchObject({
      ok: false,
      error: { subtype: "scopes" in change ? "denied" : "identity_changed" },
    });
    expect(checks).toEqual("scopes" in change ? ["old", "new"] : ["old"]);
    expect([calls, settled]).toEqual([1, 1]);
  }
});

it("rejected revalidation cannot leave an older permissive policy usable", async () => {
  for (const kind of ["policy", "json", "parser"]) {
    const subtype = kind === "json" ? "invalid_json_response" : "invalid_catalog_response";
    let reads = 0;
    let commits = 0;
    const catalog = createHttpCatalog({
      baseUrl,
      ...(kind === "parser"
        ? {
            parseResponse() {
              if (reads > 1) throw new Error("invalid catalog");
              return { version: "v1", tools: [{ ...remote, policy: { mode: "read" as const } }] };
            },
          }
        : {}),
      fetch: async () => {
        if (++reads === 1)
          return Response.json({ tools: [{ ...remote, policy: { mode: "read" } }] });
        if (kind === "json")
          return new Response("{", { headers: { "content-type": "application/json" } });
        return Response.json({
          tools: [{ ...remote, policy: { ...write, confirmation: "require" } }],
        });
      },
    });
    const runtime = createRuntime({
      catalog,
      invoker: {
        async invoke() {
          commits++;
          return { data: null };
        },
      },
    });
    expect((await runtime.listTools()).tools).toHaveLength(1);
    await expect(runtime.listTools(undefined, { refresh: true })).rejects.toMatchObject({
      subtype,
    });
    expect(await runtime.invoke({ tool: name })).toMatchObject({ ok: false, error: { subtype } });
    expect([reads, commits]).toEqual([3, 0]);
  }
});

it("custom catalog providers must validate policies before discovery and invocation", async () => {
  const descriptor = {
    ...remote,
    policy: { mode: "write", confirmation: "typo" },
  } as unknown as ToolDescriptor;
  const runtime = createRuntime({
    catalog: {
      async get() {
        return descriptor;
      },
      async list() {
        return { version: "1", fetchedAt: 1, tools: [descriptor] };
      },
      async search() {
        return [descriptor];
      },
    },
  });
  await expect(runtime.listTools()).rejects.toMatchObject({ subtype: "invalid_policy" });
  await expect(runtime.describeTool(name)).rejects.toMatchObject({ subtype: "invalid_policy" });
  expect(await runtime.invoke({ tool: name })).toMatchObject({
    ok: false,
    error: { subtype: "invalid_policy" },
  });
});

it("read and preview retries recheck authorization and never run a commit", async () => {
  for (const dryRun of [false, true]) {
    const events: string[] = [];
    const run = () => {
      events.push("run");
      if (events.length === 2) throw expired();
      return { data: null };
    };
    const runtime = createRuntime({
      auth: {
        mode: "local",
        resolve: async () => identity,
        refresh: async () => ({ ...identity, token: "new" }),
      },
      tools: [
        defineTool({
          name,
          policy: dryRun ? { ...write, dryRun: true } : { mode: "read" },
          run: dryRun
            ? () => {
                throw Error("unexpected commit");
              }
            : run,
          dryRunPreview: run,
        }),
      ],
      plugins: [
        {
          name: "record",
          beforeInvoke({ auth }) {
            events.push(auth!.token);
          },
          onSettled() {
            events.push("done");
          },
        },
      ],
    });
    expect((await runtime.invoke({ tool: name, dryRun })).ok).toBe(true);
    expect(events).toEqual(["old", "run", "new", "run", "done"]);
  }
});

it("retryable HTTP writes cannot lose or replace the key after validation", async () => {
  for (const source of ["caller", "plugin", "missing", "second", "same"]) {
    const keys: (string | null)[] = [];
    const runtime = createRuntime({
      baseUrl,
      auth: {
        mode: "local",
        resolve: async () => identity,
        refresh: async () => ({ ...identity, token: "new" }),
      },
      tools: [
        defineTool({
          name,
          policy: replay,
          async run(ctx) {
            await ctx.http.post(
              "/save",
              {},
              source === "caller" ? { headers: { "Idempotency-Key": "changed" } } : {},
            );
            return { data: null };
          },
        }),
      ],
      plugins: [
        {
          name: "headers",
          beforeHttp(req) {
            if (source === "caller" || (source === "second" && !keys.length)) return req;
            if (source === "missing") return { ...req, headers: {} };
            return {
              ...req,
              headers: { "Idempotency-Key": source === "same" ? "key" : "changed" },
            };
          },
        },
      ],
      fetch: async (_, init) => {
        keys.push(new Headers(init?.headers).get("idempotency-key"));
        return keys.length === 1 ? new Response(null, { status: 401 }) : Response.json({});
      },
    });
    const result = await runtime.invoke({ tool: name, confirmed: true, idempotencyKey: "key" });
    if (source === "same") expect(result.ok).toBe(true);
    else
      expect(result).toMatchObject({ ok: false, error: { subtype: "idempotency_key_mismatch" } });
    expect(keys).toEqual(source === "same" ? ["key", "key"] : source === "second" ? ["key"] : []);
  }
});

it("local policies cannot lose confirmation when copied", () => {
  const policy = Object.defineProperty({ mode: "write" as const }, "confirmation", {
    value: "required",
  });
  expect(() => defineTool({ name, policy, run: () => ({ data: null }) })).toThrow(/policy/);
});

it("custom providers and pre-resolved descriptors cannot declare a DELETE as a read", async () => {
  const invalid: ToolDescriptor = {
    ...remote,
    policy: { mode: "read" },
    http: { method: "DELETE", path: "/records" },
  };
  let calls = 0;
  const runtime = createRuntime({
    catalog: {
      get: async () => invalid,
      list: async () => ({ version: "1", fetchedAt: 1, tools: [invalid] }),
      search: async () => [invalid],
    },
    invoker: {
      async invoke() {
        calls++;
        return { data: null };
      },
    },
  });
  await expect(runtime.listTools()).rejects.toMatchObject({ subtype: "invalid_catalog_response" });
  await expect(runtime.describeTool(name)).rejects.toMatchObject({
    subtype: "invalid_catalog_response",
  });
  for (const descriptor of [invalid, undefined]) {
    expect(await runtime.invoke({ tool: name, descriptor })).toMatchObject({
      ok: false,
      error: { subtype: "invalid_catalog_response" },
    });
  }
  expect(calls).toBe(0);
});

it("an explicit non-retryable 401 overrides a write's replay opt-in", async () => {
  let calls = 0;
  const runtime = createRuntime({
    auth: {
      mode: "local",
      resolve: async () => identity,
      refresh: async () => ({ ...identity, token: "new" }),
    },
    tools: [
      defineTool({
        name,
        policy: replay,
        run() {
          calls++;
          throw new AuthenticationError({
            subtype: "revoked",
            code: 401,
            message: "revoked",
            retryable: false,
          });
        },
      }),
    ],
  });
  expect(
    await runtime.invoke({ tool: name, confirmed: true, idempotencyKey: "key" }),
  ).toMatchObject({ ok: false, error: { subtype: "revoked", retryable: false } });
  expect(calls).toBe(1);
});

it("a gateway can mark a 401 as final for a replayable write", async () => {
  for (const body of [{ retryable: false }, { error: { retryable: false } }]) {
    let calls = 0;
    const runtime = createRuntime({
      baseUrl,
      auth: {
        mode: "local",
        resolve: async () => identity,
        refresh: async () => ({ ...identity, token: "new" }),
      },
      fetch: async () => {
        calls++;
        return Response.json(body, { status: 401 });
      },
    });
    const result = await runtime.invoke({
      tool: name,
      descriptor: { ...remote, policy: replay },
      confirmed: true,
      idempotencyKey: "key",
    });
    expect(result).toMatchObject({ ok: false, error: { code: 401, retryable: false } });
    expect(calls).toBe(1);
  }
});
