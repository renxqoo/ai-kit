import { expect, it } from "bun:test";
import { z } from "zod";
import {
  AuthenticationError,
  createCli,
  createRuntime,
  defineHttpService,
  type ToolHttpResponse,
} from "../../../index.js";
import { forAll } from "../pbt.js";

const baseUrl = "https://company.example/v1/";
const get = {
  method: "GET",
  path: "/people/{id}",
  positionalArgs: ["id"],
  input: z.strictObject({ id: z.string().min(1), tags: z.array(z.string()).optional() }),
} as const;

it("HTTP services preserve URL segments, repeated query fields, transformed values and private settings", async () => {
  const seen: Request[] = [];
  const tools = defineHttpService({
    name: "people",
    baseUrl,
    auth: { type: "apiKey", header: "X-API-Key", value: "service-secret" },
    headers: { "X-Tenant": "default" },
    operations: {
      get: { ...get, headers: { "x-tenant": "specific" } },
      echo: { method: "GET", path: "/echo", input: z.object({ text: z.string().trim() }) },
    },
  });
  const runtime = createRuntime({
    tools,
    fetch: async (url, init) => {
      seen.push(new Request(String(url), init));
      return Response.json({ data: ["ordinary REST field"] });
    },
  });
  const listing = await runtime.listTools();
  expect(listing.tools.map((tool) => tool.name)).toEqual(["people.get", "people.echo"]);
  for (const privateValue of [baseUrl, "service-secret", "x-tenant"]) {
    expect(JSON.stringify(listing)).not.toContain(privateValue);
  }
  await forAll({ seed: 1940, runs: 24 }, async (rng) => {
    const id = rng.string("01汉 +&?#", 1, 8);
    const tags = [id, "a&b"];
    const result = await runtime.invoke({ tool: "people.get", input: { id, tags } });
    expect(result).toMatchObject({ ok: true, data: { data: ["ordinary REST field"] } });
    const req = seen.pop()!;
    expect(req.method).toBe("GET");
    const url = new URL(req.url);
    expect(decodeURIComponent(url.pathname)).toBe("/v1/people/" + id);
    expect([...url.searchParams]).toEqual(tags.map((tag) => ["tags", tag]));
    expect(req.headers.get("X-API-Key")).toBe("service-secret");
    expect(req.headers.get("X-Tenant")).toBe("specific");
    expect(req.headers.get("x-trace-id")).toBeTruthy();
  });
  await runtime.invoke({ tool: "people.echo", input: { text: " hi " } });
  expect(seen.pop()?.url).toBe(baseUrl + "echo?text=hi");
  for (const id of [null, "", "..", "a/b"]) {
    expect((await runtime.invoke({ tool: "people.get", input: { id } })).ok).toBe(false);
  }
  expect(seen).toHaveLength(0);
});

it("confirmed writes send one partitioned request and previews reveal neither credentials nor sensitive values", async () => {
  for (const method of ["POST", "PATCH", "PUT", "DELETE"] as const) {
    const seen: Request[] = [];
    let resolved = 0;
    const tools = defineHttpService({
      name: "people",
      baseUrl,
      retries: 2,
      auth: {
        type: "bearer",
        token: () => {
          resolved++;
          return "test-token";
        },
      },
      operations: {
        save: {
          method,
          path: "/people/{id}",
          payload: "body",
          query: ["notify"],
          input: z.strictObject({ id: z.string(), notify: z.boolean(), note: z.string() }),
          policy: {
            mode: "write",
            confirmation: "required",
            dryRun: true,
            idempotency: "required",
            sensitiveFields: ["/id", "/note"],
          },
        },
      },
    });
    const runtime = createRuntime({
      tools,
      fetch: async (url, init) => {
        seen.push(new Request(String(url), init));
        return Response.json({}, { status: 503 });
      },
    });
    const request = {
      tool: "people.save",
      input: { id: "private", notify: false, note: "secret" },
    };
    const preview = await runtime.invoke({ ...request, dryRun: true });
    expect(preview).toMatchObject({
      ok: true,
      data: {
        preview: {
          method,
          path: "/people/[REDACTED]",
          query: { notify: false },
          body: { note: "[REDACTED]" },
        },
      },
      meta: { dryRun: true },
    });
    for (const controls of [{}, { confirmed: true }, { idempotencyKey: "key" }]) {
      expect((await runtime.invoke({ ...request, ...controls })).ok).toBe(false);
    }
    expect(resolved).toBe(0);
    expect(seen).toHaveLength(0);
    const result = await runtime.invoke({ ...request, confirmed: true, idempotencyKey: "key" });
    expect(result).toMatchObject({ ok: false, error: { code: 503 } });
    expect(seen).toHaveLength(1);
    const req = seen[0]!;
    expect(req.method).toBe(method);
    expect(req.url).toBe(baseUrl + "people/private?notify=false");
    expect(req.headers.get("authorization")).toBe("Bearer test-token");
    expect(req.headers.get("idempotency-key")).toBe("key");
    expect(await req.json()).toEqual({ note: "secret" });
  }
});

it("service response mapping drives CLI pagination and keeps provider failures out of success results", async () => {
  const cursors: (string | null)[] = [];
  const tools = defineHttpService({
    name: "posts",
    baseUrl,
    mapResponse({ data }: ToolHttpResponse) {
      const page = z
        .object({ rows: z.array(z.number()), cursor: z.string().optional() })
        .safeParse(data);
      if (!page.success) return { state: "failed", message: "Unexpected page" };
      const { rows, cursor } = page.data;
      return {
        state: "succeeded",
        data: rows,
        meta: { pagination: { complete: cursor === undefined, nextToken: cursor } },
      };
    },
    operations: {
      list: {
        method: "GET",
        path: "/posts",
        input: z.object({ nextToken: z.string().optional() }),
      },
    },
  });
  const runtime = createRuntime({
    tools,
    fetch: async (url) => {
      const cursor = new URL(String(url)).searchParams.get("nextToken");
      cursors.push(cursor);
      return Response.json(
        cursor === "bad" ? { ok: false } : cursor ? { rows: [2] } : { rows: [1], cursor: "007" },
      );
    },
  });
  let out = "";
  const cli = createCli({ name: "company", runtime });
  expect(
    await cli.execute(["posts", "list", "--all", "--json"], {
      stdout: {
        write(s) {
          out += s;
        },
      },
      stderr: {
        write(s) {
          throw Error(s);
        },
      },
    }),
  ).toBe(0);
  expect(JSON.parse(out).data).toEqual([1, 2]);
  expect(cursors).toEqual([null, "007"]);
  expect(await runtime.invoke({ tool: "posts.list", input: { nextToken: "bad" } })).toMatchObject({
    ok: false,
    error: { subtype: "operation_failed" },
  });
});

it("read retry budgets respect cancellation, deadlines and provider vetoes", async () => {
  for (const variant of ["retry", "veto", "cancel", "timeout", "terminal"]) {
    const abort = new AbortController();
    let calls = 0;
    const tools = defineHttpService({
      name: "people",
      baseUrl,
      retries: 1,
      timeoutMs: variant === "timeout" ? 30 : 2000,
      operations: { get },
    });
    const runtime = createRuntime({
      tools,
      fetch: async () => {
        calls++;
        if (variant === "timeout") return new Promise<Response>(() => {});
        if (variant === "cancel") abort.abort();
        if (calls > 1) return Response.json(42);
        return Response.json(variant === "veto" ? { retryable: false } : {}, {
          status: variant === "terminal" ? 400 : 503,
        });
      },
    });
    const result = await runtime.invoke({
      tool: "people.get",
      input: { id: "1" },
      signal: abort.signal,
    });
    expect(calls).toBe(variant === "retry" ? 2 : 1);
    if (variant === "retry") expect(result).toMatchObject({ ok: true, data: { value: 42 } });
    else expect(result.ok).toBe(false);
  }
});

it("invalid service configuration fails at registration", () => {
  for (const config of [
    { baseUrl: "ftp://example.com" },
    { baseUrl: "/api" },
    { baseUrl: "https://example.com?key=abc" },
    { timeoutMs: 0 },
    { retries: -1 },
    { retries: 1.5 },
  ]) {
    expect(() =>
      defineHttpService({ name: "people", baseUrl, operations: { get }, ...config }),
    ).toThrow();
  }
  for (const change of [
    { path: "/bad?x=1" },
    { path: "/people/{missing}" },
    { path: "/people/{id" },
    { policy: { mode: "write" } as const },
    { method: "POST" as const, policy: { mode: "read" } as const },
  ]) {
    expect(() =>
      defineHttpService({ name: "people", baseUrl, operations: { get: { ...get, ...change } } }),
    ).toThrow();
  }
});

it("OAuth headers follow the current runtime identity and its one refresh attempt", async () => {
  const tools = defineHttpService({
    name: "people",
    baseUrl,
    auth: { type: "oauth" },
    operations: { get },
  });
  const tokens: string[] = [];
  const runtime = createRuntime({
    tools,
    fetch: async (_, init) => {
      tokens.push(new Headers(init?.headers).get("authorization")!);
      return tokens.length === 1 ? Response.json({}, { status: 401 }) : Response.json({ ok: true });
    },
  });
  const req = { tool: "people.get", input: { id: "42" } };
  expect(await runtime.invoke(req)).toMatchObject({
    ok: false,
    error: { subtype: "missing_credentials" },
  });
  expect(tokens).toHaveLength(0);
  const result = await runtime.invoke({
    ...req,
    auth: {
      mode: "local",
      resolve: async () => ({ subject: "alice", token: "first" }),
      refresh: async () => ({ subject: "alice", token: "second" }),
    },
  });
  expect(result.ok).toBe(true);
  expect(tokens).toEqual(["Bearer first", "Bearer second"]);
});

it("a per-service default cannot silently replace the caller's write receipt key", async () => {
  for (const header of ["Idempotency-Key", "X-Receipt"]) {
    let calls = 0;
    const tools = defineHttpService({
      name: "people",
      baseUrl,
      headers: () => ({ [header]: "fixed" }),
      operations: {
        save: {
          method: "POST",
          path: "/save",
          policy: { mode: "write", idempotency: "required", idempotencyHeader: header },
        },
      },
    });
    const runtime = createRuntime({
      tools,
      fetch: async () => {
        calls++;
        return Response.json({});
      },
    });
    const result = await runtime.invoke({ tool: "people.save", idempotencyKey: "unique" });
    expect(calls).toBe(0);
    expect(result).toMatchObject({ ok: false, error: { subtype: "invalid_http_service" } });
  }
});

it("one logical read shares its transient retry budget across an OAuth refresh", async () => {
  const tools = defineHttpService({
    name: "people",
    baseUrl,
    retries: 1,
    auth: { type: "oauth" },
    operations: { get },
  });
  const calls: string[] = [];
  const runtime = createRuntime({
    tools,
    auth: {
      mode: "local",
      resolve: async () => ({ subject: "alice", token: "first" }),
      refresh: async () => ({ subject: "alice", token: "second" }),
    },
    fetch: async (_, init) => {
      const index = calls.length;
      calls.push(new Headers(init?.headers).get("authorization")!);
      return Response.json({}, { status: [503, 401, 503, 200][index] });
    },
  });
  const result = await runtime.invoke({ tool: "people.get", input: { id: "42" } });
  expect(calls).toEqual(["Bearer first", "Bearer first", "Bearer second"]);
  expect(result).toMatchObject({ ok: false, error: { code: 503 } });
});

it("service bindings map headers, encode query keys once and honor per-operation response modes", async () => {
  const requests: Request[] = [];
  const tools = defineHttpService({
    baseUrl,
    auth: { type: "query", param: "access_key", value: () => "key & ?" },
    responseType: "bytes",
    includeResponseHeaders: true,
    operations: {
      file: {
        method: "GET",
        path: "/file",
        input: z.object({ rev: z.string() }),
        headerFields: { rev: "X-Revision" },
      },
      version: {
        method: "GET",
        path: "/version",
        responseType: "text",
        includeResponseHeaders: false,
      },
    },
  });
  const runtime = createRuntime({
    tools,
    fetch: async (url, init) => {
      const req = new Request(String(url), init);
      requests.push(req);
      return new Response(req.url.includes("/file") ? new Uint8Array([0, 255]) : "42", {
        status: 201,
        headers: { "x-release": "sample", "content-type": "application/octet-stream" },
      });
    },
  });
  const result = await runtime.invoke({ tool: "file", input: { rev: "v1" } });
  expect(result).toMatchObject({
    ok: true,
    data: { bytes: 2, contentType: "application/octet-stream", base64: "AP8=" },
    meta: { headers: { "x-release": "sample" }, status: 201 },
  });
  const text = await runtime.invoke({ tool: "version", input: {} });
  expect(text).toMatchObject({ ok: true, data: { value: "42" } });
  expect(text).not.toHaveProperty("meta.headers");
  expect(requests[0]?.headers.get("x-revision")).toBe("v1");
  for (const request of requests)
    expect([...new URL(request.url).searchParams]).toEqual([["access_key", "key & ?"]]);
});

it("Basic, session cookie and custom credentials are late-bound and omitted from tool discovery", async () => {
  const observed: Request[] = [];
  const runtime = createRuntime({
    tools: [
      ...defineHttpService({
        name: "basic",
        baseUrl,
        auth: { type: "basic", username: "member", password: async (ctx) => ctx.auth!.token! },
        operations: { get },
      }),
      ...defineHttpService({
        name: "session",
        baseUrl,
        auth: { type: "cookie", name: "sid", value: (ctx) => ctx.auth!.token! },
        operations: { get },
      }),
      ...defineHttpService({
        name: "custom",
        baseUrl,
        auth: {
          type: "custom",
          async resolve(ctx) {
            return {
              headers: { "X-Auth": "Token " + ctx.auth!.token },
              query: { key: ctx.auth!.token! },
            };
          },
        },
        operations: { get },
      }),
    ],
    auth: { mode: "local", resolve: async () => ({ subject: "user", token: current }) },
    fetch: async (url, init) => {
      observed.push(new Request(String(url), init));
      return Response.json({ ok: true });
    },
  });
  let current = "hidden";
  expect(JSON.stringify(await runtime.listTools())).not.toContain(current);
  await forAll({ runs: 15 }, async (rng) => {
    current = rng.string("abcdefXYZ01234_-", 1, 24);
    for (const name of ["basic", "session", "custom"])
      expect((await runtime.invoke({ tool: name + ".get", input: { id: "1" } })).ok).toBe(true);
    const [basic, cookie, custom] = observed.splice(0);
    expect(basic?.headers.get("authorization")).toBe(
      "Basic " + Buffer.from("member:" + current).toString("base64"),
    );
    expect(cookie?.headers.get("cookie")).toBe("sid=" + current);
    expect(custom?.headers.get("x-auth")).toBe("Token " + current);
    expect(new URL(custom!.url).searchParams.get("key")).toBe(current);
  });
  for (const unsafe of ["bad; extra=x", "bad\r\nheader", "bad,other", ""]) {
    current = unsafe;
    expect((await runtime.invoke({ tool: "session.get", input: { id: "1" } })).ok).toBe(false);
  }
  expect(observed).toHaveLength(0);
});

it("the success decoder cannot override an HTTP retry veto", async () => {
  for (const responseType of ["json", "text", "bytes"] as const) {
    for (const status of [401, 503]) {
      let calls = 0,
        refreshes = 0;
      const runtime = createRuntime({
        tools: defineHttpService({ baseUrl, retries: 1, responseType, operations: { get } }),
        auth: {
          mode: "local",
          resolve: async () => ({ subject: "user", token: "first" }),
          refresh: async () => ({ subject: "user", token: String(++refreshes) }),
        },
        fetch: async () => {
          calls++;
          return Response.json({ error: { subtype: "stop", retryable: false } }, { status });
        },
      });
      const result = await runtime.invoke({ tool: "get", input: { id: "a" } });
      expect([calls, refreshes], responseType).toEqual([1, 0]);
      expect(result).toMatchObject({
        ok: false,
        error: { code: status, subtype: "stop", retryable: false },
      });
    }
  }
});

it("each transient or refreshed dispatch needs a new check and a rejected check ends the read", async () => {
  for (const statuses of [
    [503, 401, 200],
    [401, 503, 200],
  ]) {
    for (const stop of [2, 3, 4]) {
      const events: string[] = [];
      let attempts = 0,
        checks = 0;
      const runtime = createRuntime({
        tools: defineHttpService({ baseUrl, retries: 1, operations: { get } }),
        auth: {
          mode: "local",
          resolve: async () => ({ subject: "user", token: "old" }),
          refresh: async () => {
            events.push("refresh");
            return { subject: "user", token: "new" };
          },
        },
        plugins: [
          {
            name: "guard",
            beforeInvoke({ auth }) {
              events.push("check " + auth!.token);
              if (++checks === stop)
                throw new AuthenticationError({ code: 401, subtype: "guard", message: "stop" });
            },
            onSettled(record) {
              events.push("done " + record.attempts);
            },
          },
        ],
        fetch: async () => {
          const status = statuses[attempts++]!;
          events.push("GET " + status);
          return Response.json({}, { status });
        },
      });
      const result = await runtime.invoke({ tool: "get", input: { id: "a" } });
      const expected: string[] = [];
      let token = "old";
      for (const [i, status] of statuses.entries()) {
        expected.push("check " + token);
        if (i + 1 === stop) break;
        expected.push("GET " + status);
        if (status === 401) {
          expected.push("refresh");
          token = "new";
        }
      }
      expect(events).toEqual([...expected, "done " + (stop - 1)]);
      if (stop === 4) expect(result.ok).toBe(true);
      else expect(result).toMatchObject({ ok: false, error: { subtype: "guard" } });
    }
  }
});
