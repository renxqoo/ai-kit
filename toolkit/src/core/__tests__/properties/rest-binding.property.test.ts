import { expect, it } from "bun:test";
import {
  assertSafeHeaderValue,
  assertSafeIdempotencyHeader,
  createRuntime,
  defineTool,
  validateRemoteHttpBinding,
  ValidationError,
  type CatalogProvider,
} from "../../index.js";
import { forAll } from "../pbt.js";

const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";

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

it("P6 (B11): REST responses preserve data siblings", async () => {
  let payload: Record<string, unknown>;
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
    fetch: async () => Response.json(payload),
  });
  for (const data of ["raw-string", null, false, 0, [1, 2], { data: "nested" }]) {
    for (const extra of [{}, { meta: { count: 1 } }, { ok: true, pagination: { next: "n" } }]) {
      payload = { id: "b1", mime: "text/plain", data, ...extra };
      const blob = await restRt.invoke({ tool: "blobs.get" });
      expect(blob.ok).toBe(true);
      if (blob.ok) expect(blob.data).toEqual(payload);
    }
  }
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

it("P13 (R7/R7a/R7c): protocol names are reserved and keys must be printable", () => {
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
});

it("R7b: a preview omits every supplied idempotency key", async () => {
  const sent: Headers[] = [];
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
      sent.push(new Headers(init?.headers));
      return Response.json({ data: { ok: true } });
    },
  });
  await forAll({ runs: 16, seed: 702 }, async (rng, i) => {
    const idempotencyKey = i === 0 ? "k1" : rng.string(ALNUM, 1, 30);
    for (const dryRun of [true, false]) {
      const result = await payRt.invoke({ tool: "orders.pay", dryRun, idempotencyKey });
      expect(result.ok).toBe(true);
      expect(sent).toHaveLength(1);
      const headers = sent.pop()!;
      expect(headers.get("x-dry-run")).toBe(dryRun ? "true" : null);
      expect(headers.get("idempotency-key")).toBe(dryRun ? null : idempotencyKey);
    }
  });

  const badIdemRes = await payRt.invoke({
    tool: "orders.pay",
    idempotencyKey: "bad\r\nheader",
  });
  expect(sent).toHaveLength(0);
  expect(badIdemRes.ok).toBe(false);
  if (!badIdemRes.ok) expect(badIdemRes.error).toBeInstanceOf(ValidationError);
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

  for (const apiKey of [{ nested: 1 }, ["a", "b"], { id: "test" }]) {
    const nonScalarRes = await restRt.invoke({
      tool: "secret.del",
      input: { apiKey },
      dryRun: true,
    });
    expect(nonScalarRes.ok).toBe(false);
    if (!nonScalarRes.ok) expect(nonScalarRes.error.subtype).toBe("invalid_path_param");
  }
  for (const apiKey of ["RAW_KEY_999", "name + suffix", "label-文件"]) {
    const redactedRestDry = await restRt.invoke({
      tool: "secret.del",
      input: { apiKey },
      dryRun: true,
    });
    expect(redactedRestDry.ok).toBe(true);
    if (redactedRestDry.ok) {
      expect(JSON.stringify(redactedRestDry.data)).not.toContain(apiKey);
      expect((redactedRestDry.data as { preview: { path: string } }).preview.path).toBe(
        "/keys/[REDACTED]",
      );
    }
  }
});
