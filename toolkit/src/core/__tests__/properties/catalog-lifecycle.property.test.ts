import { expect, it } from "bun:test";
import {
  createHttpCatalog,
  createMemoryStore,
  createRuntime,
  defineTool,
  PolicyError,
} from "../../index.js";
import { forAll } from "../pbt.js";

const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";

it("P5 (M2/M3): catalog cancellation and compaction fence pending fetches", async () => {
  let fetchCounter = 0;
  const cat = createHttpCatalog({
    baseUrl: "https://gw.example",
    staleOnError: false,
    maxTrackedKeys: 16,
    fetch: async (_u, init) => {
      const n = ++fetchCounter;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 25);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      });
      return Response.json({ version: `v${n}`, tools: [] });
    },
  });
  const alice = { subject: "alice", token: "tok1" };

  // Caller A aborts -> Caller B still succeeds
  const acA = new AbortController();
  const pA = cat.list(alice, { signal: acA.signal });
  const pB = cat.list(alice);
  await Bun.sleep(5);
  acA.abort();
  await expect(pA).rejects.toThrow(/cancelled/i);
  const snapB = await pB;
  expect(snapB.version).toBe("v1");

  // Solo caller aborts -> immediately subsequent caller starts fresh AND a third caller arriving
  // after pSoloAbort settles still coalesces onto pRecover (proves `.finally()` controller identity guard)
  const acSolo = new AbortController();
  const pSoloAbort = cat.list(alice, { refresh: true, signal: acSolo.signal });
  await Bun.sleep(2);
  acSolo.abort();
  const pRecover = cat.list(alice, { refresh: true });
  await expect(pSoloAbort).rejects.toThrow(/cancelled/i);
  const pCoalesced = cat.list(alice, { refresh: true });
  const [recovered, coalesced] = await Promise.all([pRecover, pCoalesced]);
  expect(recovered.version).toBe("v3");
  expect(coalesced.version).toBe("v3");

  // Advance this subject before starting a slow read. Unrelated invalidations then
  // compact local stamps, so the pre-compaction fetch must not populate the cache.
  await cat.invalidate!(alice);
  await cat.invalidate!(alice);
  await cat.invalidate!(alice);
  const pSlow = cat.list(alice, { refresh: true });
  await Bun.sleep(5);
  for (let i = 0; i < 24; i++) {
    await cat.invalidate!({ subject: `tenant_${i}`, token: "t", scopes: ["read"] });
  }
  await pSlow;
  const afterCompaction = await cat.list(alice);
  expect(afterCompaction.version).toBe("v5");
});

it("P5 (B7): concurrent subject invalidations remove every cached scope set", async () => {
  const asyncStore = createMemoryStore();
  let asyncFetches = 0;
  const concCat = createHttpCatalog({
    baseUrl: "https://gw-conc.example",
    cache: asyncStore,
    maxTrackedKeys: 16,
    fetch: async () => Response.json({ version: `c${++asyncFetches}`, tools: [] }),
  });
  for (const count of [2, 3, 8]) {
    const identities = Array.from({ length: count }, (_, i) => ({
      subject: "alice",
      token: "t",
      scopes: [String.fromCharCode(97 + i)],
    }));
    const before = asyncFetches;
    for (const id of identities) await concCat.list(id, { refresh: true });
    await Promise.all(identities.map(() => concCat.invalidate!({ subject: "alice", token: "" })));
    for (const [i, id] of identities.entries()) {
      const version = "c" + (before + count + i + 1);
      expect((await concCat.list(id)).version).toBe(version);
      expect((await concCat.list(id)).version).toBe(version);
    }
  }
});

it("P5 (B10): catalog 401 refreshes during discovery and invocation", async () => {
  for (const mode of ["listTools", "invoke"] as const) {
    let tok = "expired";
    let refreshed = 0;
    const gwFetch = async (url: string | URL | Request, init?: RequestInit) => {
      if (new Headers(init?.headers).get("authorization") !== "Bearer fresh") {
        return Response.json({ message: "expired" }, { status: 401 });
      }
      if (String(url).includes("/v1/tools/echo/invoke")) {
        return Response.json({ data: { echoed: true } });
      }
      return Response.json({
        version: "v1",
        tools: [
          {
            name: "echo",
            description: "Echo",
            inputSchema: { type: "object", properties: {} },
            policy: { mode: "read" },
          },
        ],
      });
    };
    const authCat = createHttpCatalog({ baseUrl: "https://gw2.example", fetch: gwFetch });
    const rt = createRuntime({
      baseUrl: "https://gw2.example",
      catalog: authCat,
      fetch: gwFetch,
      auth: {
        mode: "local",
        async resolve() {
          return { subject: "u1", token: tok, sessionId: "s1" };
        },
        async refresh() {
          refreshed++;
          tok = "fresh";
          return { subject: "u1", token: tok, sessionId: "s1" };
        },
      },
    });
    if (mode === "listTools") {
      const listed = await rt.listTools();
      expect(refreshed).toBe(1);
      expect(listed.tools.map((t) => t.name)).toEqual(["echo"]);
    } else {
      const invoked = await rt.invoke({ tool: "echo" });
      expect(refreshed).toBe(1);
      expect(invoked.ok).toBe(true);
      if (invoked.ok) expect(invoked.data).toEqual({ echoed: true });
    }
  }
});

it("P11 (R4a): invalidation during cache reads prevents obsolete 304 revalidation", async () => {
  for (const scope of ["identity", "subject", "all"]) {
    const raceStore = createMemoryStore();
    let reqs = 0;
    const raceCat = createHttpCatalog({
      baseUrl: "https://gw-r4a.example",
      cache: raceStore,
      ttlMs: 60_000,
      fetch: async (_u, init) => {
        reqs++;
        const inm = new Headers(init?.headers).get("if-none-match");
        if (reqs === 1) {
          return Response.json({ version: "v1", tools: [] }, { headers: { etag: '"e1"' } });
        }
        if (inm === '"e1"') {
          return new Response(null, { status: 304, headers: { etag: '"e1"' } });
        }
        return Response.json({ version: "v2", tools: [] }, { headers: { etag: '"e2"' } });
      },
    });
    const alice = { subject: "alice", token: "tok1", scopes: ["read"] };
    await raceCat.list(alice);
    const pRefresh = raceCat.list(alice, { refresh: true });
    await raceCat.invalidate!(
      scope === "all"
        ? undefined
        : scope === "identity"
          ? alice
          : { subject: alice.subject, token: "" },
    );
    await pRefresh;
    const afterRace = await raceCat.list(alice);
    expect(afterRace.version).toBe("v2");
  }
});

it("P11 (R4b): transient failures and policy denials have different fallback behavior", async () => {
  const alice = { subject: "alice", token: "tok1" };
  let status = 200;
  const policyCat = createHttpCatalog({
    baseUrl: "https://gw-r4b.example",
    ttlMs: 0,
    staleOnError: true,
    fetch: async () => {
      if (status === 200) return Response.json({ version: "v1", tools: [] });
      if (status === 403) {
        return Response.json({ subtype: "policy_denied", message: "Suspended" }, { status: 403 });
      }
      return Response.json({ message: "down" }, { status });
    },
  });
  expect((await policyCat.list(alice)).version).toBe("v1");
  for (status of [500, 502, 503, 504]) {
    await expect(policyCat.list(alice, { refresh: true })).rejects.toMatchObject({ code: status });
    const fallback = await policyCat.list(alice);
    expect(fallback.version).toBe("v1");
    expect(fallback.offlineError?.code).toBe(status);
  }
  status = 403;
  await expect(policyCat.list(alice)).rejects.toThrow(PolicyError);
});

it("P11 (R4c): a fresh catalog instance can invalidate all scopes of a subject", async () => {
  await forAll({ runs: 15, seed: 1112 }, async (rng) => {
    const sharedStore = createMemoryStore();
    let serverVer = "v1";
    const fetchCatalog = async () => Response.json({ version: serverVer, tools: [] });
    const proc1 = createHttpCatalog({
      baseUrl: "https://gw-r4c.example",
      cache: sharedStore,
      maxTrackedKeys: 16,
      ttlMs: 60_000,
      fetch: fetchCatalog,
    });
    const proc2 = createHttpCatalog({
      baseUrl: "https://gw-r4c.example",
      cache: sharedStore,
      maxTrackedKeys: 16,
      ttlMs: 60_000,
      fetch: fetchCatalog,
    });

    const targetScopes = [`scope_${rng.string(ALNUM, 3, 6)}`, "tools.read"];
    const targetAuth = { subject: "alice", token: "t_alice", scopes: targetScopes };
    expect((await proc1.list(targetAuth)).version).toBe("v1");

    // Exercise more subjects than the configured local tracking limit.
    for (let i = 0; i < 20; i++) {
      await proc1.list({ subject: `tenant_${i}`, token: `t_${i}` });
    }
    serverVer = "v2";
    // Invalidate from proc1 -> proc1 MUST see v2
    await proc1.invalidate!({ subject: "alice", token: "" });
    expect((await proc1.list(targetAuth)).version).toBe("v2");

    // Cross-process: proc2 (no prior reads) invalidates alice -> proc1 MUST see v3!
    serverVer = "v3";
    await proc2.invalidate!({ subject: "alice", token: "" });
    expect((await proc1.list(targetAuth)).version).toBe("v3");
  });
});

it("P11 (R4c): global invalidation fences late writes and preserves unrelated data", async () => {
  for (const count of [1, 2, 5]) {
    const sharedStore = createMemoryStore({
      "oauth:session:demo": { sessionId: "s1", accessToken: "keep-me" },
    });
    let ver = "v1";
    const started = Promise.withResolvers<void>();
    const slowGate = Promise.withResolvers<void>();
    const proc1 = createHttpCatalog({
      baseUrl: "https://gw-bcast.example",
      cache: sharedStore,
      ttlMs: 60_000,
      fetch: async () => Response.json({ version: ver, tools: [] }),
    });
    const proc2 = createHttpCatalog({
      baseUrl: "https://gw-bcast.example",
      cache: sharedStore,
      ttlMs: 60_000,
      fetch: async () => {
        const captured = ver;
        started.resolve();
        await slowGate.promise;
        return Response.json({ version: captured, tools: [] });
      },
    });
    const proc3 = createHttpCatalog({
      baseUrl: "https://gw-bcast.example",
      cache: sharedStore,
      ttlMs: 60_000,
      fetch: async () => Response.json({ version: ver, tools: [] }),
    });

    const slowInflight = proc2.list({ subject: "alice", token: "t1" });
    await started.promise;
    ver = "v2";
    await Promise.all(Array.from({ length: count }, () => proc1.invalidate!()));
    // Shared OAuth session MUST remain intact (cache.clear() never called on caller-owned store)
    expect(await sharedStore.get("oauth:session:demo")).toEqual({
      sessionId: "s1",
      accessToken: "keep-me",
    });
    // Even after proc2's stale v1 finishes writing back, proc3 sees the new gateway revision and fetches v2!
    slowGate.resolve();
    await slowInflight;
    const freshFromProc3 = await proc3.list({ subject: "alice", token: "t1" });
    expect(freshFromProc3.version).toBe("v2");
    expect(freshFromProc3.fromCache).toBe(false);
  }
});

it("P13 (R11): hybrid precedence, pre-abort, and cold catalog misses", async () => {
  for (const name of ["ping", "api.ping", "dev.api.ping"]) {
    const localPing = defineTool({
      name,
      description: "Local ping",
      requireAuth: false,
      async run() {
        return { data: { from: "local" } };
      },
    });
    let coldFetches = 0;
    const hybridCat = createHttpCatalog({
      baseUrl: "https://gw-r11.example",
      fetch: async () => {
        coldFetches++;
        return Response.json({
          version: "v1",
          tools: [
            {
              name,
              description: "Remote ping",
              inputSchema: { type: "object", properties: {} },
              policy: { mode: "read" },
            },
          ],
        });
      },
    });
    const hybridRt = createRuntime({
      baseUrl: "https://gw-r11.example",
      tools: [localPing],
      catalog: hybridCat,
      invoker: {
        async invoke() {
          return { data: { from: "remote" } };
        },
      },
    });
    // Cold-cache unknown tool executes EXACTLY 1 catalog HTTP call (no double fetch)
    const missingRes = await hybridRt.invoke({ tool: "does.not.exist" });
    expect(missingRes.ok).toBe(false);
    expect(coldFetches).toBe(1);

    // Online Hybrid precedence: remote wins consistently across listTools, describeTool, and invoke
    expect((await hybridRt.listTools()).tools[0]?.source).toBe("remote");
    expect((await hybridRt.describeTool(name))?.source).toBe("remote");
    const invPing = await hybridRt.invoke({ tool: name });
    expect(invPing.ok).toBe(true);
    if (invPing.ok) expect(invPing.data).toEqual({ from: "remote" });

    // Pre-aborted signal MUST NOT execute offline local tool
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedLocal = await createRuntime({ tools: [localPing] }).invoke({
      tool: name,
      signal: preAborted.signal,
    });
    expect(abortedLocal.ok).toBe(false);
    if (!abortedLocal.ok) expect(abortedLocal.error.subtype).toBe("cancelled");
  }
});
