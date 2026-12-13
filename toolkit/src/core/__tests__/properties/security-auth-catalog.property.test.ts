import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import * as z from "zod";
import {
  ApiError,
  assertSafeHeaderValue,
  assertSafeIdempotencyHeader,
  AuthenticationError,
  buildWwwAuthenticateHeader,
  createHttpCatalog,
  createIntrospectionVerifier,
  createJwksBearerVerifier,
  createLruCacheStore,
  createMemoryStore,
  createOAuth21Manager,
  createRuntime,
  defineTool,
  exitCodeOf,
  isPlainRecord,
  NetworkError,
  OAuth21Client,
  PolicyError,
  redactSensitive,
  startLoopbackCallbackServer,
  validateRemoteHttpBinding,
  validateToolInput,
  ValidationError,
  type CatalogProvider,
} from "../../index.js";
import { withSqliteLock } from "../../store/sqlite-lock.js";
import { forAll } from "../pbt.js";

const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";

describe("@myriosx/toolkit/core — Contract and regression properties", () => {
  it("P1 (B1/C3/C4): RFC 8707 expectedResource fails closed on missing/wrong aud and tenants never collide", async () => {
    await forAll({ runs: 60, seed: 101 }, async (rng) => {
      const resource = `https://mcp-${rng.string(ALNUM, 3, 6)}.example.com/mcp`;
      const tenantA = `t_${rng.string(ALNUM, 4, 8)}`;
      const tenantB = `t_${rng.string(ALNUM, 4, 8)}b`;
      const audCase = rng.pick(["missing", "null", "wrong", "match-str", "match-arr"] as const);
      const idCase = rng.pick(["none", "client_id", "sub"] as const);

      const verifier = createIntrospectionVerifier({
        introspectionEndpoint: "https://as.example.com/introspect",
        expectedResource: resource,
        cacheTtlMs: 0,
        fetch: async (_url, init) => {
          const tok = new URLSearchParams(String(init?.body)).get("token");
          const principal = tok === "tokA" ? tenantA : tenantB;
          const body: Record<string, unknown> = { active: true };
          if (audCase === "null") body.aud = null;
          else if (audCase === "wrong") body.aud = "https://other.example.com/mcp";
          else if (audCase === "match-str") body.aud = resource;
          else if (audCase === "match-arr") body.aud = ["https://other.example.com", resource];

          if (idCase === "client_id") body.client_id = principal;
          else if (idCase === "sub") body.sub = principal;
          return Response.json(body);
        },
      });

      const [resA, resB] = await Promise.all([verifier("tokA"), verifier("tokB")]);
      const shouldAccept =
        (audCase === "match-str" || audCase === "match-arr") && idCase !== "none";

      if (!shouldAccept) {
        expect(resA).toBeNull();
        expect(resB).toBeNull();
      } else {
        expect(resA).not.toBeNull();
        expect(resB).not.toBeNull();
        expect(resA!.subject).not.toBe(resB!.subject);
        expect(resA!.subject).not.toBe("authenticated");
      }
    });
  });

  it("P2 (B8/H9): RFC 8414 rejects mismatched issuers & unsafe schemes, and WWW-Authenticate strips CR/LF/CTLs", async () => {
    await forAll({ runs: 40, seed: 202 }, async (rng) => {
      const host = `${rng.string(ALNUM, 4, 8)}.example.com`;
      const expectedIssuer = `https://${host}`;
      const badScheme = rng.pick([
        "javascript:alert(1)",
        "file:///etc/passwd",
        "http://evil.com/t",
      ]);

      // Mismatched issuer always rejected
      const mismatchClient = new OAuth21Client({
        issuer: expectedIssuer,
        fetch: async () =>
          Response.json({
            issuer: `https://other-${host}`,
            token_endpoint: `https://other-${host}/token`,
          }),
      });
      await expect(mismatchClient.discover()).rejects.toThrow(/issuer/i);

      // Unsafe token_endpoint scheme always rejected
      const badEndpointClient = new OAuth21Client({
        issuer: expectedIssuer,
        fetch: async () =>
          Response.json({
            issuer: expectedIssuer,
            token_endpoint: badScheme,
          }),
      });
      await expect(badEndpointClient.discover()).rejects.toThrow();

      // Explicit endpoints override works even when discovery returns 404
      const overrideClient = new OAuth21Client({
        issuer: expectedIssuer,
        endpoints: { tokenEndpoint: `${expectedIssuer}/custom/token` },
        fetch: async () => new Response("Not Found", { status: 404 }),
      });
      const resolved = await overrideClient.resolveEndpoints();
      expect(resolved.tokenEndpoint).toBe(`${expectedIssuer}/custom/token`);

      // WWW-Authenticate header restricts to printable ASCII (strips CR/LF/CTLs/non-Latin1) so `new Headers()` never throws
      const dirty = `a\r\nX-Injected: 1\x00\x1f中文🚀"${rng.string(ALNUM, 2, 5)}`;
      const header = buildWwwAuthenticateHeader(
        `https://${host}/.well-known/oauth-protected-resource`,
        {
          scope: dirty,
          error: dirty,
          errorDescription: dirty,
        },
      );
      for (let i = 0; i < header.length; i++) {
        const c = header.charCodeAt(i);
        expect(c >= 0x20 && c <= 0x7e).toBe(true);
      }
      expect(() => new Headers({ "www-authenticate": header })).not.toThrow();
    });

    // OAuth21Client.discover: concurrent caller abort isolation + immediate post-abort recovery (M2)
    let discFetches = 0;
    const discClient = new OAuth21Client({
      issuer: "https://disc.example.com",
      fetch: async (_url, init) => {
        discFetches++;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 25);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          });
        });
        return Response.json({
          issuer: "https://disc.example.com",
          token_endpoint: "https://disc.example.com/token",
        });
      },
    });
    const ac1 = new AbortController();
    const d1 = discClient.discover(ac1.signal);
    const d2 = discClient.discover();
    await Bun.sleep(5);
    ac1.abort();
    await expect(d1).rejects.toThrow(/cancelled/i);
    expect((await d2).token_endpoint).toBe("https://disc.example.com/token");
    expect(discFetches).toBe(1);

    // Solo caller aborts -> immediately next caller starts fresh AND a third caller arriving after
    // the aborted entry's `.finally()` still shares the replacement entry (tests controller identity guard)
    let soloFetches = 0;
    const soloClient = new OAuth21Client({
      issuer: "https://solo.example.com",
      fetch: async (_url, init) => {
        soloFetches++;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 25);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          });
        });
        return Response.json({
          issuer: "https://solo.example.com",
          token_endpoint: "https://solo.example.com/token",
        });
      },
    });
    const acSolo = new AbortController();
    const pSolo1 = soloClient.discover(acSolo.signal);
    await Bun.sleep(2);
    acSolo.abort();
    const pSolo2 = soloClient.discover();
    await expect(pSolo1).rejects.toThrow(/cancelled/i);
    // pSolo1's `.finally()` has now settled; pSolo3 MUST still coalesce onto pSolo2 (not trigger fetch #3)
    const pSolo3 = soloClient.discover();
    const [dSolo2, dSolo3] = await Promise.all([pSolo2, pSolo3]);
    expect(dSolo2.token_endpoint).toBe("https://solo.example.com/token");
    expect(dSolo3.token_endpoint).toBe("https://solo.example.com/token");
    expect(soloFetches).toBe(2);
  });

  it("P3 (B2/C2/H1): SSRF URLs, traversal params, unsafe idempotency headers, and REST dry-run mutations are blocked", async () => {
    await forAll({ runs: 50, seed: 303 }, async (rng) => {
      const unsafePaths = [
        `https://${rng.string(ALNUM, 3, 6)}.evil.com/x`,
        `//${rng.string(ALNUM, 3, 6)}.evil.com/x`,
        `/api/../secret/${rng.string(ALNUM, 2, 5)}`,
        `/api/..?x=${rng.string(ALNUM, 2, 4)}`,
        `/api/..#${rng.string(ALNUM, 2, 4)}`,
        `/api/%2e%2e/secret/${rng.string(ALNUM, 2, 4)}`,
        `/api/%2E%2E/secret/${rng.string(ALNUM, 2, 4)}`,
        `/api/%252e%252e/secret`,
        `/api/foo%2fbar`,
        `/api/foo%5cbar`,
        `/api/%zz/invalid`,
        `/api/orders?extra=1`,
        `/api/orders#frag`,
        `relative/path/${rng.string(ALNUM, 2, 5)}`,
        `/api/bad\r\npath`,
      ];
      const path = rng.pick(unsafePaths);
      expect(() => validateRemoteHttpBinding("t.test", { method: "GET", path })).toThrow();

      const forbiddenHeaders = [
        "authorization",
        "Authorization",
        "Cookie",
        "Host",
        "X-Forwarded-For",
        "X-Real-IP",
        "Content-Type",
      ];
      expect(() => assertSafeIdempotencyHeader(rng.pick(forbiddenHeaders))).toThrow();
      expect(() => assertSafeIdempotencyHeader(`X-Idem-${rng.string(ALNUM, 3, 8)}`)).not.toThrow();
    });

    // Same-origin Bearer guard: Bearer token is NEVER forwarded to foreign origins
    const seenAuthHeaders: Array<{ url: string; auth: string | null }> = [];
    const multiOriginTool = defineTool({
      name: "net.check",
      description: "Calls internal and external URLs",
      async run(ctx) {
        await ctx.http.get("/internal");
        await ctx.http.get("https://third-party.example/public");
        return { data: { ok: true } };
      },
    });
    const rt = createRuntime({
      baseUrl: "https://gateway.example",
      tools: [multiOriginTool],
      auth: {
        mode: "local",
        async resolve() {
          return { subject: "u1", token: "TOP_SECRET_TOKEN" };
        },
      },
      fetch: async (url, init) => {
        seenAuthHeaders.push({
          url: String(url),
          auth: new Headers(init?.headers).get("authorization"),
        });
        return Response.json({ ok: true });
      },
    });
    const res = await rt.invoke({ tool: "net.check" });
    expect(res.ok).toBe(true);
    expect(seenAuthHeaders[0]).toEqual({
      url: "https://gateway.example/internal",
      auth: "Bearer TOP_SECRET_TOKEN",
    });
    expect(seenAuthHeaders[1]).toEqual({
      url: "https://third-party.example/public",
      auth: null,
    });

    // Declarative REST dry-run NEVER sends a non-GET HTTP request; traversal path params rejected
    let networkCalled = false;
    const restCatalog: CatalogProvider = {
      async list() {
        return {
          version: "v1",
          fetchedAt: Date.now(),
          tools: [
            {
              name: "orders.remove",
              description: "Delete order",
              inputSchema: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
              },
              policy: { mode: "write", confirmation: "required", dryRun: true },
              source: "remote",
              http: { method: "DELETE", path: "/orders/{id}" },
            },
          ],
        };
      },
      async get() {
        return (await this.list(null)).tools[0]!;
      },
      async search() {
        return (await this.list(null)).tools;
      },
    };
    const restRt = createRuntime({
      baseUrl: "https://gateway.example",
      catalog: restCatalog,
      fetch: async () => {
        networkCalled = true;
        return Response.json({});
      },
    });

    const dryPreview = await restRt.invoke({
      tool: "orders.remove",
      input: { id: "ord_123" },
      dryRun: true,
    });
    expect(dryPreview.ok).toBe(true);
    expect(networkCalled).toBe(false);

    for (const badId of ["", ".", "..", "a/b", "a\\b"]) {
      const badRes = await restRt.invoke({
        tool: "orders.remove",
        input: { id: badId },
        confirmed: true,
      });
      expect(badRes.ok).toBe(false);
      if (!badRes.ok) expect(badRes.error).toBeInstanceOf(ValidationError);
      expect(networkCalled).toBe(false);
    }
  });

  it("P4 (B5/C2/H5): Redaction never leaks raw secrets to onError, never crashes on arrays, and dryRun respects policy.dryRun", async () => {
    await forAll({ runs: 40, seed: 404 }, async (rng) => {
      const secret = `sec_${rng.string(ALNUM, 8, 16)}`;
      const arr = Array.from({ length: rng.int(0, 5) }, (_, i) => `item_${i}`);
      const obj = { nested: { secret }, items: arr };

      // Safe across array /length, out-of-bounds indices, and valid leaves
      const redacted = redactSensitive(obj, [
        "/nested/secret",
        "/items/length",
        "/items/99",
        "/items/0",
        "/__proto__/polluted",
      ]) as typeof obj;
      expect(redacted.nested.secret).toBe("[REDACTED]");
      expect(obj.nested.secret).toBe(secret);
      expect(redacted.items.length).toBe(arr.length);
      if (arr.length > 0) expect(redacted.items[0]).toBe("[REDACTED]");
    });

    // ValidationError still delivers redacted input to plugin.onError
    let seenInOnError: unknown;
    const writeNoDryRun = defineTool({
      name: "vault.save",
      description: "Save secret",
      input: z.object({ id: z.string().min(5), apiKey: z.string() }),
      policy: { mode: "write", dryRun: false, sensitiveFields: ["/apiKey"] },
      async run() {
        return { data: { saved: true } };
      },
    });
    const rt = createRuntime({
      tools: [writeNoDryRun],
      plugins: [
        {
          name: "audit",
          onError(_err, ev) {
            seenInOnError = ev.redactedInput;
          },
        },
      ],
    });
    const invalid = await rt.invoke({
      tool: "vault.save",
      input: { id: "x", apiKey: "SUPER_SECRET" },
    });
    expect(invalid.ok).toBe(false);
    expect((seenInOnError as { apiKey?: string })?.apiKey).toBe("[REDACTED]");

    // dryRun: true rejected when policy.dryRun !== true
    const rejectedDry = await rt.invoke({
      tool: "vault.save",
      input: { id: "valid_id", apiKey: "SUPER_SECRET" },
      dryRun: true,
    });
    expect(rejectedDry.ok).toBe(false);
    if (!rejectedDry.ok) {
      expect(rejectedDry.error).toBeInstanceOf(PolicyError);
      expect(rejectedDry.error.subtype).toBe("dry_run_not_supported");
    }
  });

  it("P5 (B3): LRU capacity and recency follow the reference model", async () => {
    // LRU strict capacity + recency order verified against reference LRU model for cap in [0..6]
    await forAll({ runs: 50, seed: 505 }, async (rng) => {
      const cap = rng.int(0, 6);
      const lru = createLruCacheStore(cap);
      const refOrder: string[] = []; // oldest -> newest
      const refValues = new Map<string, number>();

      for (let i = 0; i < 30; i++) {
        const k = `k${rng.int(0, 8)}`;
        const op = rng.pick(["set", "get", "delete"] as const);
        if (op === "set") {
          await lru.set(k, { i });
          if (cap > 0) {
            const idx = refOrder.indexOf(k);
            if (idx >= 0) refOrder.splice(idx, 1);
            refOrder.push(k);
            refValues.set(k, i);
            while (refOrder.length > cap) {
              const evicted = refOrder.shift()!;
              refValues.delete(evicted);
            }
          }
        } else if (op === "get") {
          const got = await lru.get<{ i: number }>(k);
          const expected = refValues.get(k);
          if (expected === undefined) {
            expect(got).toBeNull();
          } else {
            expect(got).toEqual({ i: expected });
            const idx = refOrder.indexOf(k);
            if (idx >= 0) {
              refOrder.splice(idx, 1);
              refOrder.push(k);
            }
          }
        } else {
          await lru.delete(k);
          const idx = refOrder.indexOf(k);
          if (idx >= 0) refOrder.splice(idx, 1);
          refValues.delete(k);
        }
      }

      expect(refOrder.length).toBeLessThanOrEqual(cap);
      for (let idx = 0; idx <= 8; idx++) {
        const k = `k${idx}`;
        const got = await lru.get<{ i: number }>(k);
        const expected = refValues.get(k);
        expect(got).toEqual(expected === undefined ? null : { i: expected });
      }
    });
  });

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
    await concCat.list({ subject: "alice", token: "t", scopes: ["a"] });
    await concCat.list({ subject: "alice", token: "t", scopes: ["b"] });
    await Promise.all([
      concCat.invalidate!({ subject: "alice", token: "" }),
      concCat.invalidate!({ subject: "alice", token: "" }),
    ]);
    const postConc = await concCat.list({ subject: "alice", token: "t", scopes: ["a"] });
    expect(postConc.version).toBe("c3");
    expect((await concCat.list({ subject: "alice", token: "t", scopes: ["b"] })).version).toBe(
      "c4",
    );
  });

  it("P5 (M2): cancelling a refresh waiter leaves other waiters independent", async () => {
    let refreshCalls = 0;
    const sessStore = createMemoryStore();
    const sessMgr = createOAuth21Manager({
      namespace: "sf-abort",
      endpoints: { tokenEndpoint: "https://as.example/token" },
      store: sessStore,
      proactiveRefreshSkewMs: 0,
      fetch: async (_u, init) => {
        const form = new URLSearchParams(String(init?.body));
        if (form.get("grant_type") === "client_credentials") {
          return Response.json({ access_token: "initial_tok", expires_in: 3600 });
        }
        const n = ++refreshCalls;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 25);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          });
        });
        return Response.json({
          access_token: `rotated_${n}`,
          refresh_token: `rt_${n}`,
          expires_in: 3600,
        });
      },
    });
    // Seed a refreshable session directly via store
    const initialAuth = await sessMgr.login({ flow: "client_credentials" });
    if (initialAuth.status !== "authenticated") throw new Error("expected authenticated");
    const seededSession = await sessStore.get<Record<string, unknown>>("oauth:session:sf-abort");
    await sessStore.set("oauth:session:sf-abort", {
      ...seededSession,
      grantFlow: "device",
      refreshToken: "rt_0",
    });
    const failedId = initialAuth.identity;

    // 1. Caller 1 aborts, Caller 2 keeps running and receives rotated_1
    const rAc1 = new AbortController();
    const r1 = sessMgr.resolver.refresh!(failedId, { signal: rAc1.signal });
    const r2 = sessMgr.resolver.refresh!(failedId);
    await Bun.sleep(5);
    rAc1.abort();
    await expect(r1).rejects.toThrow(/cancelled/i);
    const r2Res = await r2;
    expect(r2Res?.token).toBe("rotated_1");
    expect(refreshCalls).toBe(1);

    // 2. Solo caller aborts -> immediate next caller starts fresh refresh AND a third waiter arriving
    // after rSolo1 settles coalesces onto rSolo2 (proves `.finally()` controller identity guard)
    const rAcSolo = new AbortController();
    const rSolo1 = sessMgr.resolver.refresh!(r2Res!, { signal: rAcSolo.signal });
    await Bun.sleep(2);
    rAcSolo.abort();
    const rSolo2 = sessMgr.resolver.refresh!(r2Res!);
    await expect(rSolo1).rejects.toThrow(/cancelled/i);
    const rSolo3 = sessMgr.resolver.refresh!(r2Res!);
    const [rSolo2Res, rSolo3Res] = await Promise.all([rSolo2, rSolo3]);
    expect(rSolo2Res?.token).toBe("rotated_3");
    expect(rSolo3Res?.token).toBe("rotated_3");
    expect(refreshCalls).toBe(3);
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

  it("P5 (B13): logout reports missing revocation support", async () => {
    const mgr = createOAuth21Manager({
      namespace: "norev",
      endpoints: { tokenEndpoint: "https://as.example/token" },
      store: createMemoryStore(),
      fetch: async () => Response.json({ access_token: "t", expires_in: 60 }),
    });
    await mgr.login({ flow: "client_credentials" });
    expect(await mgr.logout()).toEqual({ cleared: true, revoked: false });
  });

  it("P5: a cancelled SQLite waiter cannot enter after release", async () => {
    const lockDir = mkdtempSync(join(tmpdir(), "ai-kit-lock-pbt-"));
    try {
      let waiterRan = false;
      const waiterAc = new AbortController();
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((r) => {
        releaseHolder = r;
      });
      const holder = withSqliteLock(lockDir, "shared-key", async () => {
        await holderReady;
        return "held";
      });
      await Bun.sleep(5);
      const waiter = withSqliteLock(
        lockDir,
        "shared-key",
        async () => {
          waiterRan = true;
          return "should-not-run";
        },
        { signal: waiterAc.signal },
      );
      waiterAc.abort();
      releaseHolder();
      expect(await holder).toBe("held");
      await expect(waiter).rejects.toThrow(/cancelled/i);
      expect(waiterRan).toBe(false);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  });

  it("P6 (B8): loopback completes only for the expected state", async () => {
    // Callback ignores pre-state hostile error requests and completes cleanly on valid state
    const cb = startLoopbackCallbackServer({
      expectedState: "expected_secret_state",
      timeoutMs: 2000,
    });
    try {
      const badResp = await fetch(`${cb.redirectUri}?error=access_denied&state=WRONG_STATE`);
      expect(badResp.status).toBe(400);
      const goodResp = await fetch(
        `${cb.redirectUri}?code=auth_code_99&state=expected_secret_state`,
      );
      expect(goodResp.status).toBe(200);
      expect(await goodResp.text()).toContain("Login succeeded");
      expect(await cb.wait).toEqual({ code: "auth_code_99", state: "expected_secret_state" });
    } finally {
      cb.close();
    }
  });

  it("P6 (B9): object-only input and anyOf validation", async () => {
    for (const bad of [null, "str", 123, true, [1, 2]]) {
      await expect(
        validateToolInput({ properties: { id: { type: "string" } } }, bad),
      ).rejects.toThrow(ValidationError);
    }
    const anyOfSchema = {
      type: "object",
      anyOf: [
        { type: "object", required: ["a"], properties: { a: { type: "string" } } },
        { type: "object", required: ["b"], properties: { b: { type: "number" } } },
      ],
    };
    await expect(validateToolInput(anyOfSchema, {})).rejects.toThrow(ValidationError);
    expect(await validateToolInput(anyOfSchema, { a: "ok" })).toEqual({ a: "ok" });
  });

  it("P6 (B11): REST responses preserve data siblings", async () => {
    const restCat: CatalogProvider = {
      async list() {
        return {
          version: "v1",
          fetchedAt: Date.now(),
          tools: [
            {
              name: "blobs.get",
              description: "Get blob",
              inputSchema: { type: "object", properties: {} },
              policy: { mode: "read" },
              source: "remote",
              http: { method: "GET", path: "/blobs/1" },
            },
          ],
        };
      },
      async get() {
        return (await this.list(null)).tools[0]!;
      },
      async search() {
        return (await this.list(null)).tools;
      },
    };
    const restRt = createRuntime({
      baseUrl: "https://api.example",
      catalog: restCat,
      fetch: async () => Response.json({ id: "b1", mime: "text/plain", data: "raw-string" }),
    });
    const blob = await restRt.invoke({ tool: "blobs.get" });
    expect(blob.ok).toBe(true);
    if (blob.ok) expect(blob.data).toEqual({ id: "b1", mime: "text/plain", data: "raw-string" });
  });

  it("P6 (B10): offline tools remain callable without a session", async () => {
    const offlineTool = defineTool({
      name: "local.diag",
      description: "Offline diag",
      requireAuth: false,
      async run() {
        return { data: { offline: true } };
      },
    });
    const hybridRt = createRuntime({
      catalog: createHttpCatalog({
        baseUrl: "https://unreachable.example",
        fetch: async () => {
          throw new Error("ECONNREFUSED");
        },
      }),
      tools: [offlineTool],
      auth: {
        mode: "local",
        required: true,
        async resolve() {
          return null;
        },
      },
    });
    const diagRes = await hybridRt.invoke({ tool: "local.diag" });
    expect(diagRes.ok).toBe(true);
    if (diagRes.ok) expect(diagRes.data).toEqual({ offline: true });
  });

  it("P7 (H1/H2): Stateless JWKS verifier handles RS256 & ES256, rejects malformed/null/nbf/alg-none tokens cleanly, iterates multi-key JWKS, handles bad JWKS JSON, and throttles unknown-kid refresh DoS", async () => {
    const rsaPair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const rsaPub = (await crypto.subtle.exportKey("jwk", rsaPair.publicKey)) as Record<
      string,
      unknown
    >;
    rsaPub.kid = "rsa-k1";
    rsaPub.use = "sig";
    rsaPub.alg = "RS256";

    const ecPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const ecPub = (await crypto.subtle.exportKey("jwk", ecPair.publicKey)) as Record<
      string,
      unknown
    >;
    ecPub.kid = "ec-k1";
    ecPub.use = "sig";
    ecPub.alg = "ES256";

    const ecPair2 = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const ecPub2 = (await crypto.subtle.exportKey("jwk", ecPair2.publicKey)) as Record<
      string,
      unknown
    >;
    ecPub2.kid = "ec-k2";
    ecPub2.use = "sig";
    ecPub2.alg = "ES256";

    // Decoy keys (wrong alg / wrong crv / wrong use / wrong key_ops) placed BEFORE real keys
    const decoyKeys: Record<string, unknown>[] = [
      { ...rsaPub, kid: undefined, alg: "RS384" },
      { ...rsaPub, kid: undefined, use: "enc" },
      { ...ecPub, kid: undefined, crv: "P-384" },
      { ...ecPub, kid: undefined, key_ops: ["encrypt"] },
    ];

    async function signJwt(
      alg: "RS256" | "ES256",
      privateKey: CryptoKey,
      payload: Record<string, unknown>,
      headerOverride?: Record<string, unknown>,
    ): Promise<string> {
      const h = Buffer.from(JSON.stringify({ alg, typ: "JWT", ...headerOverride })).toString(
        "base64url",
      );
      const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
      const signAlg = alg === "RS256" ? "RSASSA-PKCS1-v1_5" : { name: "ECDSA", hash: "SHA-256" };
      const sig = new Uint8Array(
        await crypto.subtle.sign(signAlg, privateKey, new TextEncoder().encode(`${h}.${p}`)),
      );
      return `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
    }

    let jwksFetches = 0;
    let activeKeys: Record<string, unknown>[] = [...decoyKeys, rsaPub, ecPub];
    const verifier = createJwksBearerVerifier({
      jwksUri: "https://auth.example/.well-known/jwks.json",
      issuer: "https://auth.example",
      expectedResource: "https://mcp.example/mcp",
      jwksRefreshCooldownMs: 60,
      fetch: async () => {
        jwksFetches++;
        return Response.json({ keys: activeKeys });
      },
    });

    const exp = Math.floor(Date.now() / 1000) + 300;
    const baseClaims = {
      iss: "https://auth.example",
      sub: "user_99",
      aud: "https://mcp.example/mcp",
      scope: "tools.read",
      exp,
    };

    // Valid RS256 (with kid) and valid ES256 (both with kid AND without kid after decoy keys!)
    const validRsa = await signJwt("RS256", rsaPair.privateKey, baseClaims, { kid: "rsa-k1" });
    expect((await verifier(validRsa))?.subject).toBe("user_99");

    const validEcWithKid = await signJwt("ES256", ecPair.privateKey, baseClaims, { kid: "ec-k1" });
    expect((await verifier(validEcWithKid))?.subject).toBe("user_99");

    const validEcNoKid = await signJwt("ES256", ecPair.privateKey, baseClaims);
    expect((await verifier(validEcNoKid))?.subject).toBe("user_99");

    // Multi-key rotation without kid: second P-256 key in JWKS still verifies after first P-256 key fails sig check
    activeKeys = [...decoyKeys, rsaPub, ecPub, ecPub2];
    const validEc2NoKid = await signJwt("ES256", ecPair2.privateKey, baseClaims);
    expect((await verifier(validEc2NoKid))?.subject).toBe("user_99");

    // Malformed / non-object JSON segments & hostile non-string `aud` (e.g. `{"toString":null}`)
    // MUST return null (NEVER throw TypeError -> HTTP 503!) (H1 + R3 High #1)
    const malformedTokens = [
      "bnVsbA.bnVsbA.sig", // null.null.sig
      "MTIz.MTIz.sig", // 123.123.sig
      "W10.W10.sig", // [].[]
      "..",
      "not-a-jwt",
      `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify(baseClaims)).toString("base64url")}.sig`,
      `${Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url")}.${Buffer.from(JSON.stringify(baseClaims)).toString("base64url")}.sig`,
      `${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ ...baseClaims, aud: { toString: null } })).toString("base64url")}.sig`,
      `${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ ...baseClaims, aud: [{ toString: null }] })).toString("base64url")}.sig`,
      `${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ ...baseClaims, aud: 12345 })).toString("base64url")}.sig`,
    ];
    for (const bad of malformedTokens) {
      expect(await verifier(bad)).toBeNull();
    }

    // Non-numeric / future nbf and non-string kid rejected (H1)
    expect(
      await verifier(
        await signJwt(
          "RS256",
          rsaPair.privateKey,
          { ...baseClaims, nbf: "tomorrow" },
          {
            kid: "rsa-k1",
          },
        ),
      ),
    ).toBeNull();
    expect(
      await verifier(
        await signJwt(
          "RS256",
          rsaPair.privateKey,
          { ...baseClaims, nbf: Math.floor(Date.now() / 1000) + 300 },
          { kid: "rsa-k1" },
        ),
      ),
    ).toBeNull();
    expect(
      await verifier(
        await signJwt("RS256", rsaPair.privateKey, baseClaims, { kid: 123 as unknown as string }),
      ),
    ).toBeNull();

    // Tampered payload, missing aud, expired rejected
    const [h, , s] = validRsa.split(".");
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...baseClaims, sub: "admin" })).toString("base64url")}.${s}`;
    expect(await verifier(tampered)).toBeNull();
    expect(
      await verifier(
        await signJwt("RS256", rsaPair.privateKey, { iss: "https://auth.example", sub: "u", exp }),
      ),
    ).toBeNull();
    expect(
      await verifier(
        await signJwt("RS256", rsaPair.privateKey, {
          ...baseClaims,
          exp: Math.floor(Date.now() / 1000) - 10,
        }),
      ),
    ).toBeNull();

    // Unknown-kid DoS protection: after cooldown expires, 20 distinct forged unknown kids trigger
    // EXACTLY 1 forced refresh (proving cooldown both expired once and throttled the next 19) (H2)
    await Bun.sleep(70); // ensure cooldown window has elapsed
    const fetchesBeforeFlood = jwksFetches;
    for (let i = 0; i < 20; i++) {
      const forged = await signJwt("RS256", rsaPair.privateKey, baseClaims, {
        kid: `unknown-forged-${i}`,
      });
      expect(await verifier(forged)).toBeNull();
    }
    expect(jwksFetches - fetchesBeforeFlood).toBe(1);

    // Pre-aborted AbortSignal must NOT launch network fetches or leak unhandled rejections (R3 M2)
    const abortedAc = new AbortController();
    abortedAc.abort();
    let abortedIntrospectCalls = 0;
    const abortedIntrospect = createIntrospectionVerifier({
      introspectionEndpoint: "https://as.example/introspect",
      fetch: async () => {
        abortedIntrospectCalls++;
        throw new Error("should not be called");
      },
    });
    await expect(abortedIntrospect("tok", abortedAc.signal)).rejects.toThrow(/cancelled/i);
    expect(abortedIntrospectCalls).toBe(0);

    let abortedJwksCalls = 0;
    const abortedJwks = createJwksBearerVerifier({
      jwksUri: "https://as.example/.well-known/jwks.json",
      issuer: "https://auth.example",
      expectedResource: "https://mcp.example/mcp",
      fetch: async () => {
        abortedJwksCalls++;
        throw new Error("should not be called");
      },
    });
    await expect(abortedJwks(validRsa, abortedAc.signal)).rejects.toThrow(/cancelled/i);
    expect(abortedJwksCalls).toBe(0);

    // Malformed JWKS JSON throws structured ApiError (code 502, retryable) instead of raw SyntaxError (H2)
    const badJwksVerifier = createJwksBearerVerifier({
      jwksUri: "https://broken-jwks.example/.well-known/jwks.json",
      issuer: "https://auth.example",
      expectedResource: "https://mcp.example/mcp",
      fetch: async () => new Response("<html>502 Bad Gateway</html>", { status: 200 }),
    });
    try {
      await badJwksVerifier(validRsa);
      expect.unreachable("Expected bad JWKS JSON to throw ApiError");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).subtype).toBe("jwks_invalid");
      expect((err as ApiError).code).toBe(502);
    }
  });

  it("P10 (R2/R13): Local OAuth sessions fail closed on expiry/revocation/abort, token auth errors map to exit 3, and discovery security errors never fall back to overrides", async () => {
    await forAll({ runs: 30, seed: 1010 }, async (rng) => {
      const ns = `p10_${rng.string(ALNUM, 4, 8)}`;
      const expiredOffsetMs = rng.int(1, 300_000);
      const hasRefresh = rng.bool();

      const store = createMemoryStore();
      await store.set(`oauth:session:${ns}`, {
        sessionId: `sess_${rng.string(ALNUM, 4, 6)}`,
        accessToken: `expired_${rng.string(ALNUM, 6, 10)}`,
        ...(hasRefresh ? { refreshToken: `rt_${rng.string(ALNUM, 6, 10)}` } : {}),
        expiresAt: Date.now() - expiredOffsetMs,
        scopes: ["read"],
        grantFlow: "device",
        user: { subject: `u_${rng.string(ALNUM, 3, 6)}` },
        storedAt: Date.now() - expiredOffsetMs - 10_000,
      });

      const mgr = createOAuth21Manager({
        namespace: ns,
        endpoints: { tokenEndpoint: "https://as.example/token" },
        store,
        fetch: async () =>
          Response.json({ error: "invalid_grant", error_description: "revoked" }, { status: 400 }),
      });

      let executed = false;
      const rt = createRuntime({
        tools: [
          defineTool({
            name: "vault.read",
            description: "Protected local tool",
            async run() {
              executed = true;
              return { data: { secret: true } };
            },
          }),
        ],
        auth: mgr.resolver,
      });

      // Expired unrefreshable OR revoked-refresh sessions MUST fail closed (never execute protected local tool)
      const res = await rt.invoke({ tool: "vault.read" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBeInstanceOf(AuthenticationError);
      expect(executed).toBe(false);
      if (hasRefresh) {
        expect(await store.get(`oauth:session:${ns}`)).toBeNull();
      }

      // Auth endpoint errors (`invalid_grant`, `invalid_client`, `unauthorized_client`) classify as AuthenticationError (exit 3)
      const oauthErrCode = rng.pick(["invalid_grant", "invalid_client", "unauthorized_client"]);
      const client = new OAuth21Client({
        endpoints: {
          tokenEndpoint: "https://as.example/token",
          deviceAuthorizationEndpoint: "https://as.example/device",
        },
        fetch: async () => Response.json({ error: oauthErrCode }, { status: 400 }),
      });
      for (const call of [
        () =>
          client.exchangeAuthorizationCode({
            code: "c",
            codeVerifier: "v",
            redirectUri: "http://127.0.0.1:9000/cb",
          }),
        () => client.requestDeviceAuthorization({ scope: "read" }),
      ]) {
        try {
          await call();
          expect.unreachable("Expected AuthenticationError");
        } catch (err) {
          expect(err).toBeInstanceOf(AuthenticationError);
          expect(exitCodeOf((err as AuthenticationError).category)).toBe(3);
        }
      }

      // RFC 8414 §3.3 issuer_mismatch & unsafe_oauth_url MUST NOT be masked by explicit endpoint overrides
      const host = `${rng.string(ALNUM, 4, 8)}.example.com`;
      const mixupClient = new OAuth21Client({
        issuer: `https://${host}`,
        endpoints: { tokenEndpoint: `https://${host}/fallback/token` },
        fetch: async () =>
          Response.json({
            issuer: `https://evil-${host}`,
            token_endpoint: `https://evil-${host}/token`,
          }),
      });
      await expect(mixupClient.resolveEndpoints()).rejects.toThrow(/issuer/i);

      const unsafeMetaClient = new OAuth21Client({
        issuer: `https://${host}`,
        endpoints: { tokenEndpoint: `https://${host}/fallback/token` },
        fetch: async () =>
          Response.json({
            issuer: `https://${host}`,
            token_endpoint: `http://evil-${host}/token`,
          }),
      });
      await expect(unsafeMetaClient.resolveEndpoints()).rejects.toThrow(/https/i);
    });

    // Non-expired session within proactive skew whose refresh returns `invalid_grant` clears session & returns null
    const soonStore = createMemoryStore();
    await soonStore.set("oauth:session:p10_soon_revoked", {
      sessionId: "s_soon",
      accessToken: "soon_tok",
      refreshToken: "revoked_rt",
      expiresAt: Date.now() + 5_000,
      scopes: ["read"],
      grantFlow: "device",
      user: { subject: "dave" },
      storedAt: Date.now(),
    });
    const soonMgr = createOAuth21Manager({
      namespace: "p10_soon_revoked",
      endpoints: { tokenEndpoint: "https://as.example/token" },
      store: soonStore,
      fetch: async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    });
    expect(await soonMgr.resolver.resolve()).toBeNull();
    expect(await soonStore.get("oauth:session:p10_soon_revoked")).toBeNull();

    // Proactive refresh cancellation MUST propagate NetworkError("cancelled") and never run local tools
    const cancelStore = createMemoryStore();
    await cancelStore.set("oauth:session:p10_cancel", {
      sessionId: "s_cancel",
      accessToken: "soon_expiring",
      refreshToken: "rt_cancel",
      expiresAt: Date.now() + 5_000,
      scopes: ["read"],
      grantFlow: "device",
      user: { subject: "carol" },
      storedAt: Date.now(),
    });
    const cancelMgr = createOAuth21Manager({
      namespace: "p10_cancel",
      endpoints: { tokenEndpoint: "https://as.example/token" },
      store: cancelStore,
      fetch: async (_u, init) => {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 200);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new Error("aborted"));
          });
        });
        return Response.json({ access_token: "fresh", expires_in: 3600 });
      },
    });
    let ranAfterCancel = false;
    const cancelRt = createRuntime({
      tools: [
        defineTool({
          name: "local.op",
          description: "Protected",
          async run() {
            ranAfterCancel = true;
            return { data: { ok: true } };
          },
        }),
      ],
      auth: cancelMgr.resolver,
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort("stop"), 10);
    const cancelledRes = await cancelRt.invoke({ tool: "local.op", signal: ac.signal });
    expect(cancelledRes.ok).toBe(false);
    if (!cancelledRes.ok) {
      expect(cancelledRes.error).toBeInstanceOf(NetworkError);
      expect(cancelledRes.error.subtype).toBe("cancelled");
    }
    expect(ranAfterCancel).toBe(false);
  });

  it("P11 (R4d): binding paths must pass validation at every encoding depth", async () => {
    // R4d: N-encoded path traversal (1..10 passes) always rejected
    await forAll({ runs: 50, seed: 1111 }, async (rng) => {
      const passes = rng.int(1, 10);
      const rawPayload = rng.pick(["..", ".", "a/b", "a\\b", "x?y", "x#y", "bad\n"]);
      let encoded = rawPayload;
      for (let i = 0; i < passes; i++) {
        encoded = encodeURIComponent(encoded);
      }
      expect(() =>
        validateRemoteHttpBinding("t.trav", { method: "GET", path: `/api/${encoded}/tail` }),
      ).toThrow();
    });
  });

  it("P11 (R4a): invalidation during cache reads prevents obsolete 304 revalidation", async () => {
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
    const alice = { subject: "alice", token: "tok1" };
    await raceCat.list(alice);
    const pRefresh = raceCat.list(alice, { refresh: true });
    await raceCat.invalidate!(alice);
    await pRefresh;
    const afterRace = await raceCat.list(alice);
    expect(afterRace.version).toBe("v2");
  });

  it("P11 (R4b): transient failures and policy denials have different fallback behavior", async () => {
    const alice = { subject: "alice", token: "tok1" };
    let mode: "ok" | "policy" | "503" = "ok";
    const policyCat = createHttpCatalog({
      baseUrl: "https://gw-r4b.example",
      ttlMs: 0,
      staleOnError: true,
      fetch: async () => {
        if (mode === "ok") return Response.json({ version: "v1", tools: [] });
        if (mode === "policy") {
          return Response.json({ subtype: "policy_denied", message: "Suspended" }, { status: 403 });
        }
        return Response.json({ message: "down" }, { status: 503 });
      },
    });
    expect((await policyCat.list(alice)).version).toBe("v1");
    mode = "503";
    expect((await policyCat.list(alice)).version).toBe("v1");
    mode = "policy";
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
    {
      const sharedStore = createMemoryStore({
        "oauth:session:demo": { sessionId: "s1", accessToken: "keep-me" },
      });
      let ver = "v1";
      let releaseSlowFetch!: () => void;
      const slowGate = new Promise<void>((r) => {
        releaseSlowFetch = r;
      });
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
          await slowGate;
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
      await Bun.sleep(5);
      ver = "v2";
      await proc1.invalidate!();
      // Shared OAuth session MUST remain intact (cache.clear() never called on caller-owned store)
      expect(await sharedStore.get("oauth:session:demo")).toEqual({
        sessionId: "s1",
        accessToken: "keep-me",
      });
      // Even after proc2's stale v1 finishes writing back, proc3 sees the new gateway revision and fetches v2!
      releaseSlowFetch();
      await slowInflight;
      const freshFromProc3 = await proc3.list({ subject: "alice", token: "t1" });
      expect(freshFromProc3.version).toBe("v2");
      expect(freshFromProc3.fromCache).toBe(false);
    }
  });

  it("P12 (R5a): queued MemoryStore cancellations preserve FIFO and mutual exclusion", async () => {
    // R5a: MemoryStore pre-aborted & queued abort isolation + FIFO mutual exclusion
    await forAll({ runs: 20, seed: 1212 }, async (rng) => {
      const store = createMemoryStore({ counter: { n: 0 } });
      const preAc = new AbortController();
      preAc.abort("pre");
      let ranPre = false;
      await expect(
        store.transact(
          "counter",
          (tx) => {
            ranPre = true;
            tx.write({ n: 999 });
          },
          { signal: preAc.signal },
        ),
      ).rejects.toThrow(/cancelled/i);
      expect(ranPre).toBe(false);

      // Hold lock, queue N waiters, abort half of them promptly BEFORE releasing holder
      let releaseHolder!: () => void;
      const holderGate = new Promise<void>((r) => {
        releaseHolder = r;
      });
      let activeCount = 0;
      let maxConcurrent = 0;
      const holder = store.transact("counter", async (tx) => {
        activeCount++;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        await holderGate;
        const cur = (tx.read() as { n: number }) ?? { n: 0 };
        tx.write({ n: cur.n + 1 });
        activeCount--;
      });

      const waiterCount = rng.int(3, 6);
      const controllers: AbortController[] = [];
      const shouldAbort: boolean[] = [];
      const waiterPromises: Array<Promise<void>> = [];

      for (let i = 0; i < waiterCount; i++) {
        const ac = new AbortController();
        const abortMe = rng.bool();
        controllers.push(ac);
        shouldAbort.push(abortMe);
        waiterPromises.push(
          store.transact(
            "counter",
            async (tx) => {
              activeCount++;
              maxConcurrent = Math.max(maxConcurrent, activeCount);
              const cur = (tx.read() as { n: number }) ?? { n: 0 };
              tx.write({ n: cur.n + 1 });
              activeCount--;
            },
            { signal: ac.signal },
          ),
        );
      }

      // Abort chosen waiters while holder is STILL holding the lock — they MUST reject immediately!
      for (let i = 0; i < waiterCount; i++) {
        if (shouldAbort[i]) {
          controllers[i]!.abort("cancel_waiter");
          await expect(waiterPromises[i]!).rejects.toThrow(/cancelled/i);
        }
      }

      releaseHolder();
      await holder;
      let expectedIncrements = 1;
      for (let i = 0; i < waiterCount; i++) {
        if (!shouldAbort[i]) {
          await waiterPromises[i]!;
          expectedIncrements++;
        }
      }
      expect(maxConcurrent).toBe(1);
      expect(await store.get("counter")).toEqual({ n: expectedIncrements });
    });
  });

  it("P12 (R5b/R5c): SQLite observes deadlines and serializes across processes", async () => {
    const lockDir = mkdtempSync(join(tmpdir(), "ai-kit-lock-p12-"));
    try {
      expect(
        await withSqliteLock(lockDir, "trylock-free", () => "immediate", { timeoutMs: 0 }),
      ).toBe("immediate");

      let releaseHolder!: () => void;
      const holderGate = new Promise<void>((r) => {
        releaseHolder = r;
      });
      const holder = withSqliteLock(lockDir, "k1", async () => {
        await holderGate;
        return "held";
      });
      await Bun.sleep(10);

      // Contended `timeoutMs: 0` rejects immediately with lock_timeout
      await expect(
        withSqliteLock(lockDir, "k1", async () => "never", { timeoutMs: 0 }),
      ).rejects.toThrow(/acquire local lock/i);

      // Queued timeout fires well before holder releases
      const t0 = performance.now();
      await expect(
        withSqliteLock(lockDir, "k1", async () => "never", { timeoutMs: 25 }),
      ).rejects.toThrow(/acquire local lock/i);
      expect(performance.now() - t0).toBeLessThan(150);

      // Queued AbortSignal rejects immediately while holder is still active
      const ac = new AbortController();
      const abortWaiter = withSqliteLock(lockDir, "k1", async () => "never", {
        signal: ac.signal,
      });
      ac.abort("early");
      await expect(abortWaiter).rejects.toThrow(/cancelled/i);

      // Subsequent non-aborted waiter still proceeds once holder finishes
      const nextWaiter = withSqliteLock(lockDir, "k1", async () => "ok");
      releaseHolder();
      expect(await holder).toBe("held");
      expect(await nextWaiter).toBe("ok");

      // R5c: Real cross-process mutual exclusion across two spawned Bun processes
      const logFile = join(lockDir, "xproc.log");
      const sqliteLockPath = join(import.meta.dir, "../../store/sqlite-lock.ts");
      const worker = `
        import { appendFileSync } from "node:fs";
        import { withSqliteLock } from ${JSON.stringify(sqliteLockPath)};
        await withSqliteLock(process.env.LOCK_DIR!, "xproc-key", async () => {
          appendFileSync(process.env.LOG_FILE!, process.env.PROC_ID! + ":enter\\n");
          await Bun.sleep(40);
          appendFileSync(process.env.LOG_FILE!, process.env.PROC_ID! + ":exit\\n");
        });
      `;
      const p1 = Bun.spawn(["bun", "-e", worker], {
        env: { ...process.env, LOCK_DIR: lockDir, LOG_FILE: logFile, PROC_ID: "P1" },
      });
      const p2 = Bun.spawn(["bun", "-e", worker], {
        env: { ...process.env, LOCK_DIR: lockDir, LOG_FILE: logFile, PROC_ID: "P2" },
      });
      const [c1, c2] = await Promise.all([p1.exited, p2.exited]);
      expect(c1).toBe(0);
      expect(c2).toBe(0);
      const events = (await Bun.file(logFile).text()).trim().split("\n");
      expect(events.length).toBe(4);
      const serialized =
        (events[0] === "P1:enter" && events[1] === "P1:exit") ||
        (events[0] === "P2:enter" && events[1] === "P2:exit");
      expect(serialized).toBe(true);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  });

  it("P13 (R7): protocol headers are reserved and previews omit idempotency keys", async () => {
    // R7a/R7b/R7c: Protocol headers forbidden, dryRun never sends Idempotency-Key, CTLs in idempotencyKey rejected
    const forbiddenProtocolHeaders = [
      "X-Dry-Run",
      "x-dry-run",
      "X-AI-Kit-Channel",
      "X-Trace-Id",
      "X-Catalog-Version",
      "X-HTTP-Method-Override",
      "X-Method-Override",
      "X-Original-URL",
      "X-Rewrite-URL",
    ];
    for (const h of forbiddenProtocolHeaders) {
      expect(() => assertSafeIdempotencyHeader(h)).toThrow();
    }
    for (const badVal of [
      "",
      "   ",
      "abc\r\nX-Evil: 1",
      "abc\r\n",
      "\r\nabc",
      "\tabc",
      "abc\u00a0",
      "val\x00null",
      "non\u2603ascii",
    ]) {
      expect(() => assertSafeHeaderValue(badVal, "idempotencyKey")).toThrow(ValidationError);
    }

    let capturedHeaders: Record<string, string> = {};
    const writeCat: CatalogProvider = {
      async list() {
        return {
          version: "v1",
          fetchedAt: Date.now(),
          tools: [
            {
              name: "orders.pay",
              description: "Pay",
              inputSchema: { type: "object", properties: {} },
              policy: { mode: "write", dryRun: true, idempotency: "optional" },
              source: "remote",
            },
          ],
        };
      },
      async get() {
        return (await this.list(null)).tools[0]!;
      },
      async search() {
        return (await this.list(null)).tools;
      },
    };
    const payRt = createRuntime({
      baseUrl: "https://gw-r7.example",
      catalog: writeCat,
      fetch: async (_u, init) => {
        capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        return Response.json({ data: { ok: true } });
      },
    });
    const dryPay = await payRt.invoke({ tool: "orders.pay", dryRun: true, idempotencyKey: "k1" });
    expect(dryPay.ok).toBe(true);
    expect(capturedHeaders["x-dry-run"]).toBe("true");
    expect(capturedHeaders["idempotency-key"]).toBeUndefined();

    const badIdemRes = await payRt.invoke({
      tool: "orders.pay",
      idempotencyKey: "bad\r\nheader",
    });
    expect(badIdemRes.ok).toBe(false);
    if (!badIdemRes.ok) expect(badIdemRes.error).toBeInstanceOf(ValidationError);
  });

  it("P13 (R9): verifier recovery and response limits", async () => {
    expect(() =>
      createIntrospectionVerifier({ introspectionEndpoint: "http://remote.insecure.example/i" }),
    ).toThrow();
    expect(() =>
      createJwksBearerVerifier({
        jwksUri: "http://remote.insecure.example/jwks",
        issuer: "https://as.example",
      }),
    ).toThrow();
    expect(() =>
      createJwksBearerVerifier({
        jwksUri: "https://as.example/jwks",
        issuer: "http://remote.insecure.example",
      }),
    ).toThrow();

    const ec1 = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const ec2 = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const jwk1 = {
      ...(await crypto.subtle.exportKey("jwk", ec1.publicKey)),
      kid: "k1",
      use: "sig",
      alg: "ES256",
    };
    const jwk2 = {
      ...(await crypto.subtle.exportKey("jwk", ec2.publicKey)),
      kid: "k2",
      use: "sig",
      alg: "ES256",
    };
    const signEc = async (priv: CryptoKey, hdr: Record<string, unknown>) => {
      const h = Buffer.from(JSON.stringify(hdr)).toString("base64url");
      const p = Buffer.from(
        JSON.stringify({
          iss: "https://as-r9.example",
          sub: "alice",
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
      ).toString("base64url");
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          priv,
          new TextEncoder().encode(`${h}.${p}`),
        ),
      );
      return `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
    };
    let jwksCalls = 0;
    const recoveryVerifier = createJwksBearerVerifier({
      jwksUri: "https://as-r9.example/jwks.json",
      issuer: "https://as-r9.example",
      jwksRefreshCooldownMs: 60_000,
      fetch: async () => {
        jwksCalls++;
        if (jwksCalls === 1) return Response.json({ keys: [jwk1] });
        if (jwksCalls === 2) return new Response("unavailable", { status: 503 });
        return Response.json({ keys: [jwk1, jwk2] });
      },
    });
    const jwt1 = await signEc(ec1.privateKey, { alg: "ES256", kid: "k1" });
    const jwt2 = await signEc(ec2.privateKey, { alg: "ES256", kid: "k2" });
    expect((await recoveryVerifier(jwt1))?.subject).toBe("alice");
    // Transient 503 throws (mapped to HTTP 503) and MUST NOT poison cooldown for recovery!
    await expect(recoveryVerifier(jwt2)).rejects.toThrow(ApiError);
    expect((await recoveryVerifier(jwt2))?.subject).toBe("alice");
    // RFC 7515 `crit` extension rejected
    const jwtCrit = await signEc(ec1.privateKey, {
      alg: "ES256",
      kid: "k1",
      crit: ["ext"],
      ext: true,
    });
    expect(await recoveryVerifier(jwtCrit)).toBeNull();

    // Oversized introspection response preserves non-retryable `response_too_large`
    const bigIntrospect = createIntrospectionVerifier({
      introspectionEndpoint: "https://as-r9.example/introspect",
      fetch: async () => new Response("x".repeat(600 * 1024), { status: 200 }),
    });
    try {
      await bigIntrospect("tok");
      expect.unreachable("Expected response_too_large");
    } catch (err) {
      expect(err).toBeInstanceOf(NetworkError);
      expect((err as NetworkError).subtype).toBe("response_too_large");
      expect((err as NetworkError).retryable).toBe(false);
    }
  });

  it("P13 (R11): hybrid precedence, pre-abort, and cold catalog misses", async () => {
    const localPing = defineTool({
      name: "ping",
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
              name: "ping",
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
    expect((await hybridRt.describeTool("ping"))?.source).toBe("remote");
    const invPing = await hybridRt.invoke({ tool: "ping" });
    expect(invPing.ok).toBe(true);
    if (invPing.ok) expect(invPing.data).toEqual({ from: "remote" });

    // Pre-aborted signal MUST NOT execute offline local tool
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedLocal = await createRuntime({ tools: [localPing] }).invoke({
      tool: "ping",
      signal: preAborted.signal,
    });
    expect(abortedLocal.ok).toBe(false);
    if (!abortedLocal.ok) expect(abortedLocal.error.subtype).toBe("cancelled");
  });

  it("P13 (R12): REST requires own scalar parameters and redacts previews", async () => {
    const restCat: CatalogProvider = {
      async list() {
        return {
          version: "v1",
          fetchedAt: Date.now(),
          tools: [
            {
              name: "proto.get",
              description: "Proto",
              inputSchema: { type: "object", properties: {} },
              policy: { mode: "read" },
              source: "remote",
              http: { method: "GET", path: "/items/{toString}" },
            },
            {
              name: "secret.del",
              description: "Del",
              inputSchema: { type: "object", properties: { apiKey: {} } },
              policy: { mode: "write", dryRun: true, sensitiveFields: ["/apiKey"] },
              source: "remote",
              http: { method: "DELETE", path: "/keys/{apiKey}" },
            },
          ],
        };
      },
      async get(n) {
        return (await this.list(null)).tools.find((t) => t.name === n) ?? null;
      },
      async search() {
        return (await this.list(null)).tools;
      },
    };
    const restRt = createRuntime({
      baseUrl: "https://api-r12.example",
      catalog: restCat,
      fetch: async () => Response.json({ ok: true }),
    });
    const protoRes = await restRt.invoke({ tool: "proto.get", input: {} });
    expect(protoRes.ok).toBe(false);
    if (!protoRes.ok) expect(protoRes.error.subtype).toBe("missing_path_param");

    const nonScalarRes = await restRt.invoke({
      tool: "secret.del",
      input: { apiKey: { nested: 1 } },
      dryRun: true,
    });
    expect(nonScalarRes.ok).toBe(false);
    if (!nonScalarRes.ok) expect(nonScalarRes.error.subtype).toBe("invalid_path_param");

    const redactedRestDry = await restRt.invoke({
      tool: "secret.del",
      input: { apiKey: "RAW_KEY_999" },
      dryRun: true,
    });
    expect(redactedRestDry.ok).toBe(true);
    if (redactedRestDry.ok) {
      expect(JSON.stringify(redactedRestDry.data)).not.toContain("RAW_KEY_999");
      expect((redactedRestDry.data as { preview: { path: string } }).preview.path).toBe(
        "/keys/[REDACTED]",
      );
    }
  });

  it("P13 (R14): schema references, structural equality and shared input objects", async () => {
    await expect(
      validateToolInput(
        {
          $defs: { S: { type: "string" } },
          properties: { x: { $ref: "#/$defs/S", minLength: 5 } },
        },
        { x: "ab" },
      ),
    ).rejects.toThrow(ValidationError);
    await expect(
      validateToolInput(
        { $defs: { Loop: { $ref: "#/$defs/Loop" } }, properties: { x: { $ref: "#/$defs/Loop" } } },
        { x: "anything" },
      ),
    ).rejects.toThrow(ValidationError);
    await expect(
      validateToolInput({ properties: { x: { $ref: "#/$defs/Missing" } } }, { x: 1 }),
    ).rejects.toThrow(ValidationError);

    expect(
      await validateToolInput(
        {
          type: "object",
          properties: { cfg: { enum: [{ a: 1, b: [2, 3] }] }, zero: { const: 0 } },
        },
        { cfg: { b: [2, 3], a: 1 }, zero: -0 },
      ),
    ).toEqual({ cfg: { b: [2, 3], a: 1 }, zero: -0 });

    for (const nonPlain of [new Date(), /re/, new Map(), new Set(), new Uint8Array(2)]) {
      expect(isPlainRecord(nonPlain)).toBe(false);
    }

    const shared = { secret: "s", fn: () => {} };
    const dag = redactSensitive({ a: shared, b: shared }, ["/a/secret"]) as {
      a: { secret: string };
      b: { secret: string; fn: string };
    };
    expect(dag.a.secret).toBe("[REDACTED]");
    expect(dag.b).toEqual({ secret: "s", fn: "[Function]" });
  });
});
