import { expect, it } from "bun:test";
import { createHttpCatalog, createRuntime, defineTool } from "@myriosx/toolkit/core";
import { forAll } from "../../core/__tests__/pbt.js";
import { createHttpMcpHandler } from "../index.js";
import { app, call, list } from "./http-fixture.js";

it("offline discovery lists exactly the callable local tools in direct, adaptive and meta mode", async () => {
  await forAll({ seed: 914, runs: 12 }, async (rng, i) => {
    const count = rng.int(1, 5);
    const tools = Array.from({ length: count + 1 }, (_, n) =>
      defineTool({
        name: "op" + n,
        description: "Query",
        requireAuth: n === count,
        run() {
          return { data: { n } };
        },
      }),
    );
    const mode = (["direct", "adaptive", "meta"] as const)[i % 3]!;
    const adaptiveThreshold = rng.int(1, 5);
    const mcp = createHttpMcpHandler({
      ...app,
      mode,
      adaptiveThreshold,
      runtime: createRuntime({ tools, auth: { mode: "local", resolve: async () => null } }),
    });
    try {
      const names = tools.slice(0, count).map((t) => t.descriptor.name);
      const listed = (await list(mcp))?.map((t) => t.name);
      if (mode === "meta" || (mode === "adaptive" && count > adaptiveThreshold)) {
        expect(listed).toEqual(["search_tools", "describe_tool", "invoke_tool"]);
        const data = (await call(mcp, "search_tools")).data as Array<{ name: string }>;
        expect(data.map((t) => t.name)).toEqual(names);
        expect((await call(mcp, "invoke_tool", { name: names[0] })).data).toEqual({ n: 0 });
      } else {
        expect(listed).toEqual(names);
        expect((await call(mcp, names[0]!)).data).toEqual({ n: 0 });
        expect((await call(mcp, "op" + count)).error?.subtype).toBe("unauthenticated");
      }
    } finally {
      await mcp.close();
    }
  });
});

it("B10: all MCP routes preserve offline diagnostic state after catalog errors", async () => {
  for (const status of [401, 502]) {
    for (const mode of ["direct", "adaptive", "meta"] as const) {
      const runtime = createRuntime({
        auth: { mode: "local", resolve: async () => ({ subject: "Alice", token: "" }) },
        catalog: createHttpCatalog({
          baseUrl: "https://gateway.example",
          fetch: async () => new Response(null, { status }),
        }),
        tools: [
          defineTool({
            name: "local.check",
            description: "Check",
            requireAuth: false,
            run: (ctx) => ({ data: { name: ctx.auth?.subject ?? null } }),
          }),
        ],
      });
      const mcp = createHttpMcpHandler({ ...app, runtime, mode, adaptiveThreshold: 0 });
      try {
        const result =
          mode === "direct"
            ? await call(mcp, "local_check")
            : await call(mcp, "invoke_tool", { name: "local.check" });
        expect(result.data).toEqual({ name: status === 401 ? null : "Alice" });
      } finally {
        await mcp.close();
      }
    }
  }
});

it("direct misses do at most one authoritative lookup with cold or warm cache", async () => {
  await forAll({ seed: 915, runs: 10 }, async (rng, i) => {
    let lookups = 0;
    const catalog = createHttpCatalog({
      baseUrl: "https://gateway.example",
      fetch: async () => Response.json({ version: String(++lookups), tools: [] }),
    });
    const mcp = createHttpMcpHandler({
      ...app,
      mode: "direct",
      runtime: createRuntime({ catalog }),
    });
    try {
      if (i % 2) await list(mcp);
      const before = lookups;
      const missed = await call(mcp, "missing_" + rng.string("abc", 1, 8));
      expect(missed.error?.subtype).toBe("tool_not_found");
      expect(lookups - before).toBe(1);
    } finally {
      await mcp.close();
    }
  });
});

it("adaptive meta calls use one snapshot for mode, descriptor and invocation version", async () => {
  for (const method of ["describe_tool", "invoke_tool", "search_tools"]) {
    for (const state of ["cold", "hit", "new", "absent", "cached-absent", "refresh"] as const) {
      if (state === "refresh" && method === "invoke_tool") continue;
      if (method === "search_tools" && state.includes("absent")) continue;
      let lookups = 0;
      const catalog = createHttpCatalog({
        baseUrl: "https://gateway.example",
        ttlMs: state === "cold" || state === "absent" ? 0 : 60_000,
        fetch: async () => {
          const version = "v" + ++lookups;
          const tools = [{ name: "always", description: version, policy: { mode: "read" } }];
          if (!state.includes("absent") && !(state === "new" && lookups === 1)) {
            tools.push({ name: "test", description: version, policy: { mode: "read" } });
          }
          return Response.json({ version, tools });
        },
      });
      const mcp = createHttpMcpHandler({
        ...app,
        adaptiveThreshold: 0,
        runtime: createRuntime({
          catalog,
          invoker: {
            async invoke(tool, _input, ctx) {
              return { data: { description: tool.description, version: ctx.catalogVersion } };
            },
          },
        }),
      });
      try {
        const warm = state !== "cold" && state !== "absent";
        if (warm) await list(mcp);
        const before = lookups;
        const args = method === "search_tools" ? { query: "test" } : { name: "test" };
        const res = await call(mcp, method, {
          ...args,
          ...(state === "refresh" ? { refresh: true } : {}),
        });
        const cached = state === "hit" || (state === "new" && method === "search_tools");
        expect(lookups - before).toBe(cached ? 0 : 1);
        const version = warm && !cached ? "v2" : "v1";
        if (state.includes("absent")) expect(res.error?.subtype).toBe("tool_not_found");
        else if (method === "search_tools") {
          expect(res.data).toEqual(
            state === "new" ? [] : [{ name: "test", description: version, mode: "read" }],
          );
        } else if (method === "describe_tool") {
          expect(res.data).toMatchObject({
            name: "test",
            description: version,
            policy: { mode: "read" },
          });
        } else {
          expect(res.data).toEqual({ description: version, version });
        }
      } finally {
        await mcp.close();
      }
    }
  }
});

it("switching to meta on a forced refresh never refreshes a custom provider twice", async () => {
  for (const method of ["search_tools", "describe_tool", "invoke_tool"]) {
    const reads: boolean[] = [];
    const runtime = createRuntime({
      catalog: {
        async list(_auth, opts) {
          reads.push(!!opts?.refresh);
          return {
            version: "1",
            fetchedAt: Date.now(),
            tools: opts?.refresh
              ? [
                  defineTool({ name: "item", description: "Item", run: () => ({ data: null }) })
                    .descriptor,
                ]
              : [],
          };
        },
        async get() {
          return null;
        },
        async search() {
          return [];
        },
      },
    });
    const mcp = createHttpMcpHandler({ ...app, adaptiveThreshold: 0, runtime });
    try {
      const res = await call(
        mcp,
        method,
        method === "search_tools" ? { refresh: true } : { name: "missing" },
      );
      if (method === "search_tools") expect(res.data).toHaveLength(1);
      else expect(res.error?.subtype).toBe("tool_not_found");
      expect(reads).toEqual([false, true]);
    } finally {
      await mcp.close();
    }
  }
});

it("SDK, CLI and MCP offline reads agree on identity after 401 refresh and a failed retry", async () => {
  const { createCli } = await import("@myriosx/toolkit/cli");
  for (const status of [401, 502, 503, "offline"]) {
    for (const route of ["sdk", "cli", "direct", "meta"]) {
      let current = { subject: "alice", token: "one", name: "before" };
      let requests = 0;
      const runtime = createRuntime({
        auth: {
          mode: "local",
          resolve: async () => current,
          refresh: async () => (current = { ...current, token: "two", name: "after" }),
        },
        catalog: createHttpCatalog({
          baseUrl: "https://gateway.example",
          fetch: async () => {
            if (++requests === 1) return new Response(null, { status: 401 });
            if (status === "offline") throw new Error("offline");
            return new Response(null, { status: Number(status) });
          },
        }),
        tools: [
          defineTool({
            name: "check",
            requireAuth: false,
            run: (ctx) => ({ data: { name: ctx.auth?.name ?? null } }),
          }),
        ],
      });
      let data: unknown;
      if (route === "sdk") {
        const result = await runtime.invoke({ tool: "check" });
        if (!result.ok) throw result.error;
        data = result.data;
      } else if (route === "cli") {
        const cli = createCli({ name: "check", runtime });
        let out = "";
        const code = await cli.execute(["check", "--json"], {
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
        });
        expect(code).toBe(0);
        data = JSON.parse(out).data;
      } else {
        const mode = route === "direct" ? "direct" : "meta";
        const mcp = createHttpMcpHandler({ ...app, mode, runtime });
        try {
          data = (
            await (mode === "direct"
              ? call(mcp, "check")
              : call(mcp, "invoke_tool", { name: "check" }))
          ).data;
        } finally {
          await mcp.close();
        }
      }
      expect(data, route + " " + status).toEqual({ name: status === 401 ? null : "after" });
      expect(requests).toBe(2);
    }
  }
});

it("only names advertised by the current mode can dispatch business calls", async () => {
  for (const mode of ["direct", "adaptive", "meta"] as const)
    for (const threshold of [0, 1, 2]) {
      let executions = 0;
      const tool = defineTool({ name: "jobs.list", run: () => ({ data: { n: ++executions } }) });
      const mcp = createHttpMcpHandler({
        ...app,
        runtime: createRuntime({ tools: [tool] }),
        mode,
        adaptiveThreshold: threshold,
      });
      try {
        const meta = mode === "meta" || (mode === "adaptive" && threshold < 1);
        expect((await list(mcp))?.map((t) => t.name)).toEqual(
          meta ? ["search_tools", "describe_tool", "invoke_tool"] : ["jobs_list"],
        );
        for (const name of ["jobs.list", meta ? "jobs_list" : "invoke_tool"]) {
          expect(
            (await call(mcp, name, name === "invoke_tool" ? { name: "jobs.list" } : {})).error
              ?.subtype,
          ).toBe("tool_not_found");
          expect(executions).toBe(0);
        }
        const success = meta
          ? await call(mcp, "invoke_tool", { name: "jobs.list" })
          : await call(mcp, "jobs_list");
        expect(success.data).toEqual({ n: 1 });
      } finally {
        await mcp.close();
      }
    }
});

it("a refreshed adaptive listing governs describe and invoke even when the target now exists", async () => {
  for (const method of ["describe_tool", "invoke_tool"])
    for (const explicit of [false, true]) {
      if (method === "invoke_tool" && explicit) continue;
      let reads = 0,
        executions = 0;
      const catalog = createHttpCatalog({
        baseUrl: "https://gateway.example",
        fetch: async () => {
          const names = ++reads === 1 ? ["first", "second"] : ["target"];
          return Response.json({
            version: String(reads),
            tools: names.map((name) => ({ name, policy: { mode: "read" } })),
          });
        },
      });
      const mcp = createHttpMcpHandler({
        ...app,
        adaptiveThreshold: 1,
        runtime: createRuntime({
          catalog,
          invoker: {
            async invoke() {
              executions++;
              return { data: null };
            },
          },
        }),
      });
      try {
        await list(mcp);
        const reply = await call(mcp, method, {
          name: "target",
          ...(explicit ? { refresh: true } : {}),
        });
        expect(reply.error?.subtype).toBe("tool_not_found");
        expect([reads, executions]).toEqual([2, 0]);
        expect((await list(mcp))?.map((t) => t.name)).toEqual(["target"]);
      } finally {
        await mcp.close();
      }
    }
});
