import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";
import {
  createFileStore,
  createHttpCatalog,
  createMemoryStore,
  createLruCacheStore,
  createRuntime,
  defineTool,
  NetworkError,
  selectFromCatalog,
  type AuthIdentity,
  type CatalogSnapshot,
  type ToolDescriptor,
} from "../../index.js";
import { forAll } from "../pbt.js";

const baseUrl = "https://catalog.example";

it("all 48 lookup states distinguish confirmed absence, an inconclusive miss and an offline failure", async () => {
  const tool: ToolDescriptor = {
    name: "check",
    description: "Check",
    inputSchema: {},
    policy: { mode: "read" },
    source: "remote",
  };
  const cause = new NetworkError({ subtype: "connection_error", message: "offline" });
  const bit = [false, true];
  for (const fromCache of [true, false, undefined]) {
    for (const hit of bit)
      for (const offline of bit)
        for (const forced of bit)
          for (const added of bit) {
            const reads: boolean[] = [];
            const lookup = selectFromCatalog(
              async (refresh): Promise<CatalogSnapshot> => {
                reads.push(refresh);
                if (reads.length > 2) throw new Error("unexpected third lookup");
                return reads.length === 1
                  ? {
                      version: "first",
                      fetchedAt: 1,
                      tools: hit ? [tool] : [],
                      fromCache,
                      offlineError: offline ? cause : undefined,
                    }
                  : { version: "second", fetchedAt: 2, tools: added ? [tool] : [] };
              },
              (tools) => tools.find((tool) => tool.name === "check"),
              { refresh: forced },
            );
            if (offline && !hit) {
              await expect(lookup).rejects.toBe(cause);
              expect(reads).toEqual([forced]);
            } else {
              const result = await lookup;
              const authoritative = forced || fromCache === false;
              const retry = !hit && !authoritative;
              expect(reads).toEqual(retry ? [false, true] : [forced]);
              expect(result.listed.version).toBe(retry ? "second" : "first");
              expect(result.match).toBe(hit || (retry && added) ? tool : null);
            }
          }
  }
});

it("an invalidation fences late 200 and 304 writes from any other catalog, without flushing siblings", async () => {
  await forAll({ runs: 24, seed: 1404 }, async (rng, i) => {
    const cache = rng.bool() ? createMemoryStore() : createLruCacheStore(32);
    const subject = rng.string("abcdef", 1, 12);
    const account = { subject, token: "t", scopes: ["list", "read"] };
    const sibling = { ...account, scopes: ["write"] };
    const scope = i % 3;
    const target =
      scope === 0
        ? { ...account, scopes: ["read", "list", "read"] }
        : scope === 1
          ? { subject, token: "" }
          : undefined;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let version = "old";
    const reader = createHttpCatalog({
      baseUrl,
      cache,
      fetch: async () => Response.json({ version, tools: [] }, { headers: { etag: '"abc"' } }),
    });
    const writer = createHttpCatalog({
      baseUrl,
      cache,
      fetch: async (_url, init) => {
        const conditional = new Headers(init?.headers).get("if-none-match");
        entered.resolve();
        await release.promise;
        if (conditional) return new Response(null, { status: 304 });
        return Response.json({ version: "old", tools: [] });
      },
    });
    if (i % 2 === 0) await reader.list(account);
    await reader.list(sibling);
    const stale = writer.list(account, { refresh: true });
    await entered.promise;
    version = "new";
    await reader.invalidate!(target);
    release.resolve();
    await stale;
    const current = await reader.list(account);
    expect(current.version).toBe("new");
    expect(current.fromCache).toBe(false);
    expect((await reader.list(sibling)).version).toBe(scope === 0 ? "old" : "new");
    expect((await writer.list(account)).version).toBe("new");
  });
});

it("cached scope sets are order independent and the public catalog has a distinct identity", async () => {
  await forAll({ runs: 16, seed: 1405 }, async (rng) => {
    const cache = createMemoryStore();
    let reads = 0;
    const catalog = createHttpCatalog({
      baseUrl,
      cache,
      fetch: async () => Response.json({ version: String(++reads), tools: [] }),
    });
    const subject = "anonymous";
    const auth = { subject, token: "user" };
    const scopes = ["read", rng.string("abcd", 1, 5)];
    const scoped = { ...auth, scopes };
    const identities: (AuthIdentity | null)[] = [null, auth, scoped];
    for (const [index, id] of identities.entries()) {
      expect((await catalog.list(id)).version).toBe(String(index + 1));
    }
    expect(
      (await catalog.list({ ...auth, scopes: [...scopes].reverse().concat(scopes) })).version,
    ).toBe("3");
    await catalog.invalidate!(null);
    expect((await catalog.list(auth)).version).toBe("2");
    expect((await catalog.list(null)).version).toBe("4");
    await catalog.invalidate!(auth);
    expect((await catalog.list(null)).version).toBe("4");
    expect((await catalog.list(scoped)).version).toBe("5");
  });
});

it("explicit refresh reports the upstream outage, ordinary reads can use stale data", async () => {
  for (const status of [429, 500, 502, 503, 504]) {
    let online = true;
    const catalog = createHttpCatalog({
      baseUrl,
      ttlMs: 0,
      fetch: async () =>
        online
          ? Response.json({ version: "v1", tools: [] })
          : new Response("unavailable", { status }),
    });
    await catalog.list(null);
    online = false;
    expect(await catalog.list(null)).toMatchObject({ version: "v1", fromCache: true });
    await expect(catalog.list(null, { refresh: true })).rejects.toMatchObject({ code: status });
  }
});

it("duplicate remote names cannot make describe, routing and invocation select different policies", async () => {
  await forAll({ runs: 12, seed: 1406 }, async (rng) => {
    const name = "items." + rng.string("abcdef", 1, 5);
    const catalog = createHttpCatalog({
      baseUrl,
      fetch: async () =>
        Response.json({
          version: "v1",
          tools: [
            { name, policy: { mode: "read" } },
            { name, policy: { mode: "write", confirmation: "required" } },
          ],
        }),
    });
    const runtime = createRuntime({ catalog });
    await expect(runtime.listTools()).rejects.toMatchObject({
      subtype: "invalid_catalog_response",
    });
    await expect(runtime.describeTool(name)).rejects.toMatchObject({
      subtype: "invalid_catalog_response",
    });
  });
});

it("live snapshots survive unrelated local generation compaction", async () => {
  for (const cache of [undefined, createMemoryStore(), createLruCacheStore(32)]) {
    let reads = 0;
    const catalog = createHttpCatalog({
      baseUrl,
      cache,
      maxTrackedKeys: 16,
      fetch: async () => Response.json({ version: String(++reads), tools: [] }),
    });
    await catalog.list(null);
    for (let i = 0; i < 18; i++) await catalog.invalidate!({ subject: "other" + i, token: "" });
    expect(await catalog.list(null)).toMatchObject({ version: "1", fromCache: true });
  }
});

it("LRU capacity counts catalog snapshots, including at sizes one to three", async () => {
  for (let capacity = 1; capacity <= 6; capacity++) {
    let reads = 0;
    const cache = createLruCacheStore(capacity);
    const options = {
      baseUrl,
      cache,
      fetch: async () => Response.json({ version: String(++reads), tools: [] }),
    };
    const write = createHttpCatalog(options);
    const read = createHttpCatalog(options);
    const ids = Array.from({ length: capacity }, (_, i) => ({
      subject: "account" + i,
      token: "t",
    }));
    for (const identity of ids) await write.list(identity);
    for (const [i, identity] of ids.entries()) {
      expect(await read.list(identity)).toMatchObject({ version: String(i + 1), fromCache: true });
    }
    await write.invalidate!(ids[0]!);
    expect((await read.list(ids[0]!)).fromCache).toBe(false);
  }
});

it("R4: a pending marker initialization cannot revive a snapshot after invalidation and eviction", async () => {
  const account = { subject: "orders", scopes: ["read"], token: "" };
  for (const capacity of [1, 2]) {
    for (const target of [undefined, { subject: account.subject, token: "" }, account]) {
      const cache = createLruCacheStore(capacity);
      const markers = cache.revisions!;
      const visible = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let writes = 0;
      let version = "old";
      const fetch = async () => Response.json({ version, tools: [] });
      const reader = createHttpCatalog({
        baseUrl,
        fetch,
        cache: {
          ...cache,
          revisions: {
            ...markers,
            async set(key, value) {
              await markers.set(key, value);
              if (++writes === 3) visible.resolve();
              await release.promise;
            },
          },
        },
      });
      const writer = createHttpCatalog({ baseUrl, cache, fetch });
      const pending = reader.list(account);
      await visible.promise;
      try {
        expect((await writer.list(account)).version).toBe("old");
        version = "new";
        await writer.invalidate!(target);
        // Evict revisions only. The old snapshot remains in its data slot.
        for (let i = 0; i < 3 * capacity; i++) {
          await writer.invalidate!({ subject: "other" + i, token: "" });
        }
        const after = reader.list(account);
        // Let every in-memory read join the outstanding initializations.
        await new Promise<void>((resume) => setImmediate(resume));
        release.resolve();
        expect((await after).version).toBe("new");
        expect((await writer.list(account)).version).toBe("new");
      } finally {
        release.resolve();
        await pending;
      }
    }
  }
});

it("cancellation while checking stale eligibility takes precedence over fallback", async () => {
  for (const status of [429, 503]) {
    const storage = createMemoryStore();
    const controller = new AbortController();
    let failed = false;
    const cache = {
      ...storage,
      async get<T>(key: string) {
        if (failed) controller.abort();
        return storage.get<T>(key);
      },
    };
    let reads = 0;
    const catalog = createHttpCatalog({
      baseUrl,
      cache,
      ttlMs: 0,
      fetch: async () => {
        if (!reads++) return Response.json({ version: "v1", tools: [] });
        failed = true;
        return new Response("down", { status });
      },
    });
    await catalog.list(null);
    await expect(catalog.list(null, { signal: controller.signal })).rejects.toMatchObject({
      subtype: "cancelled",
    });
  }
});

it("the shared cache agrees with a deletion model on all 512 three-operation traces", async () => {
  const ids = [
    { subject: "a", token: "a", scopes: ["read"] },
    { subject: "a", token: "a", scopes: ["write"] },
    { subject: "b", token: "b", scopes: ["read"] },
  ];
  // Three reads, one forced read, two exact invalidations, one subject, one broadcast.
  const alphabet = [
    "read0",
    "read1",
    "read2",
    "refresh0",
    "clear0",
    "clear1",
    "clearA",
    "clearAll",
  ] as const;
  for (const first of alphabet)
    for (const second of alphabet)
      for (const third of alphabet) {
        const trace = [first, second, third];
        const cache = createMemoryStore();
        const model = new Map<number, string>();
        let version = 0;
        const client = () =>
          createHttpCatalog({
            baseUrl,
            cache,
            fetch: async () => Response.json({ version: String(version), tools: [] }),
          });
        const reader = client();
        const invalidator = client();
        async function check(i: number, refresh = false) {
          const hit = !refresh && model.has(i);
          if (!hit) model.set(i, String(version));
          const actual = await reader.list(ids[i]!, { refresh });
          expect([actual.version, actual.fromCache], trace.join(" / ")).toEqual([
            model.get(i)!,
            hit,
          ]);
        }
        for (const action of trace) {
          version++;
          switch (action) {
            case "read0":
              await check(0);
              break;
            case "read1":
              await check(1);
              break;
            case "read2":
              await check(2);
              break;
            case "refresh0":
              await check(0, true);
              break;
            case "clear0":
            case "clear1": {
              const index = action === "clear0" ? 0 : 1;
              model.delete(index);
              await invalidator.invalidate!(ids[index]!);
              break;
            }
            case "clearA":
              model.delete(0);
              model.delete(1);
              await invalidator.invalidate!({ subject: "a", token: "" });
              break;
            case "clearAll":
              model.clear();
              await invalidator.invalidate!();
          }
        }
        version++;
        for (const index of ids.keys()) await check(index);
      }
});

it("a separate Bun process can invalidate a file-backed fetch before its response arrives", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-kit-revisions-"));
  try {
    const account = { subject: "reader", token: "t", scopes: ["docs"] };
    const module = join(import.meta.dir, "../../index.ts");
    for (const target of [account, { subject: account.subject, token: "" }, undefined]) {
      let reads = 0;
      const catalog = createHttpCatalog({
        baseUrl,
        cache: createFileStore({ dir }),
        fetch: async () => {
          if (++reads === 1) {
            const worker = Bun.spawn([
              process.execPath,
              "-e",
              `
              import {createHttpCatalog,createFileStore} from ${JSON.stringify(module)};
              const catalog = createHttpCatalog({baseUrl:${JSON.stringify(baseUrl)}, cache:createFileStore({dir:${JSON.stringify(dir)}})});
              await catalog.invalidate(${JSON.stringify(target)});
            `,
            ]);
            expect(await worker.exited).toBe(0);
          }
          return Response.json({ version: String(reads), tools: [] });
        },
      });
      await catalog.list(account, { refresh: true });
      expect(await catalog.list(account)).toMatchObject({ version: "2", fromCache: false });
      expect(await catalog.list(account)).toMatchObject({ version: "2", fromCache: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("concurrent stale and forced callers share one fetch and apply their own fallback rule", async () => {
  for (const forceFirst of [true, false]) {
    let requests = 0;
    const catalog = createHttpCatalog({
      baseUrl,
      ttlMs: 0,
      fetch: async () =>
        ++requests === 1
          ? Response.json({ version: "v1", tools: [] })
          : new Response("offline", { status: 503 }),
    });
    await catalog.list(null);
    const requestsByPolicy = [forceFirst, !forceFirst].map((refresh) =>
      catalog.list(null, { refresh }),
    );
    const responses = await Promise.allSettled(requestsByPolicy);
    expect(requests).toBe(2);
    expect(responses[forceFirst ? 0 : 1]).toMatchObject({
      status: "rejected",
      reason: { code: 503 },
    });
    expect(responses[forceFirst ? 1 : 0]).toMatchObject({
      status: "fulfilled",
      value: { version: "v1", fromCache: true },
    });
  }
});

it("M2: all cancellation subsets of four concurrent catalog callers preserve the surviving result", async () => {
  for (let cancelled = 0; cancelled < 16; cancelled++) {
    let count = 0;
    const entered = Promise.withResolvers<AbortSignal>();
    const response = Promise.withResolvers<void>();
    const catalog = createHttpCatalog({
      baseUrl,
      fetch: async (_url, init) => {
        if (++count === 1) {
          entered.resolve(init!.signal!);
          await response.promise;
        }
        return Response.json({ version: String(count), tools: [] });
      },
    });
    const callers = Array.from({ length: 4 }, () => new AbortController());
    const results = Promise.allSettled(
      callers.map((c) => catalog.list(null, { signal: c.signal })),
    );
    const shared = await entered.promise;
    callers.forEach((c, i) => {
      if (cancelled & (1 << i)) c.abort();
    });
    expect(shared.aborted).toBe(cancelled === 15);
    response.resolve();
    for (const [i, result] of (await results).entries()) {
      if (cancelled & (1 << i)) {
        expect(result).toMatchObject({ status: "rejected", reason: { subtype: "cancelled" } });
      } else {
        expect(result).toMatchObject({ status: "fulfilled", value: { version: "1" } });
      }
    }
    expect(count).toBe(1);
    expect((await catalog.list(null)).version).toBe(cancelled === 15 ? "2" : "1");
  }
});

it("only a nonblank version identifies a catalog, independent of parser or former field names", async () => {
  for (const custom of [true, false])
    for (const alternate of [undefined, "ignored"]) {
      for (const version of [undefined, null, "", "  ", 0, "current"]) {
        const body = { version, catalogVersion: alternate, tools: [] };
        const catalog = createHttpCatalog({
          baseUrl,
          fetch: async () => Response.json(body),
          ...(custom
            ? { parseResponse: () => body as { version: string; tools: ToolDescriptor[] } }
            : {}),
        });
        if (version === "current") expect((await catalog.list(null)).version).toBe(version);
        else
          await expect(catalog.list(null)).rejects.toMatchObject({
            subtype: "invalid_catalog_response",
          });
      }
    }
});

it("a custom catalog cannot change the selected operation by reordering duplicates or installing a local tool", async () => {
  for (const local of ["none", "different", "overlap"])
    for (const reverse of [true, false]) {
      const name = "orders.find";
      const tools: ToolDescriptor[] = ["first", "last"].map((description) => ({
        name,
        description,
        source: "remote",
        policy: { mode: "read" },
        inputSchema: {},
      }));
      if (reverse) tools.reverse();
      let calls = 0;
      const runtime = createRuntime({
        tools:
          local === "none"
            ? []
            : [
                defineTool({
                  name: local === "overlap" ? name : "other",
                  run() {
                    calls++;
                    return { data: null };
                  },
                }),
              ],
        catalog: {
          list: async () => ({ version: "1", tools, fetchedAt: 0 }),
          get: async () => tools[0]!,
          search: async () => tools,
        },
        invoker: {
          async invoke() {
            calls++;
            return { data: null };
          },
        },
      });
      const error = { subtype: "invalid_catalog_response" };
      await expect(runtime.listTools()).rejects.toMatchObject(error);
      await expect(runtime.describeTool(name)).rejects.toMatchObject(error);
      await expect(runtime.searchTools("orders")).rejects.toMatchObject(error);
      await expect(runtime.catalog.search("orders", null)).rejects.toMatchObject(error);
      expect(await runtime.invoke({ tool: name })).toMatchObject({ ok: false, error });
      expect(calls).toBe(0);
      tools.pop();
      const expected = tools[0]!;
      expect(await runtime.catalog.search("orders", null)).toEqual([expected]);
      expect(await runtime.describeTool(name)).toBe(expected);
      expect((await runtime.invoke({ tool: name })).ok).toBe(true);
      expect(calls).toBe(1);
    }
});
