import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  buildWwwAuthenticateHeader,
  createHttpCatalog,
  createIntrospectionVerifier,
  createMemoryStore,
  createOAuth21Manager,
  createProtectedResourceMetadata,
  createRuntime,
  extractBearerToken,
  OAuth21Client,
} from "../index.js";

it("endpoint resolution uses the client's discovery method and caches its result", async () => {
  const issuer = "https://issuer.example.com";
  const signal = new AbortController().signal;
  let calls = 0;
  let fetches = 0;
  class CustomClient extends OAuth21Client {
    override async discover(received?: AbortSignal) {
      expect(received).toBe(signal);
      calls++;
      return { issuer, token_endpoint: issuer + "/custom" };
    }
  }
  const client = new CustomClient({
    issuer,
    fetch: async () => {
      fetches++;
      return Response.json({ issuer, token_endpoint: issuer + "/network" });
    },
  });
  expect((await client.resolveEndpoints(signal)).tokenEndpoint).toBe(issuer + "/custom");
  expect((await client.resolveEndpoints()).tokenEndpoint).toBe(issuer + "/custom");
  expect(calls).toBe(1);
  expect(fetches).toBe(0);
});

describe("@myriosx/toolkit/core — OAuth 2.1 (RFC 8414/8628/7591/9728/8707) and dynamic HttpCatalog", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let refreshCount = 0;
  let catalogVersion = "v1";
  let enabledTools = [
    {
      name: "orders.list",
      description: "List orders",
      inputSchema: {
        type: "object",
        properties: { status: { type: "string", enum: ["paid", "unpaid"] } },
        additionalProperties: false,
      },
      policy: { mode: "read" },
    },
    {
      name: "orders.delete",
      description: "Delete order",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      policy: { mode: "write", confirmation: "required" },
    },
  ];
  let catalogRequests = 0;
  let validAccessToken = "access_v1";

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);

        if (url.pathname === "/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/oauth/authorize`,
            token_endpoint: `${baseUrl}/oauth/token`,
            device_authorization_endpoint: `${baseUrl}/oauth/device`,
            revocation_endpoint: `${baseUrl}/oauth/revoke`,
            registration_endpoint: `${baseUrl}/oauth/register`,
            userinfo_endpoint: `${baseUrl}/oauth/userinfo`,
            code_challenge_methods_supported: ["S256"],
          });
        }

        if (url.pathname === "/oauth/register" && req.method === "POST") {
          const auth = req.headers.get("authorization");
          if (auth !== "Bearer init_reg_token") {
            return Response.json({ error: "invalid_token" }, { status: 401 });
          }
          return Response.json({
            client_id: "dyn_client_1",
            client_secret: "dyn_secret_1",
          });
        }

        if (url.pathname === "/oauth/device" && req.method === "POST") {
          return Response.json({
            device_code: "dev_code_1",
            user_code: "ABCD-1234",
            verification_uri: `${baseUrl}/verify`,
            expires_in: 300,
            interval: 1,
          });
        }

        if (url.pathname === "/oauth/token" && req.method === "POST") {
          const body = new URLSearchParams(await req.text());
          const grant = body.get("grant_type");
          if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
            validAccessToken = "access_v1";
            return Response.json({
              access_token: validAccessToken,
              refresh_token: "refresh_v1",
              expires_in: 3600,
              scope: "tools.read tools.write",
            });
          }
          if (grant === "refresh_token") {
            refreshCount++;
            validAccessToken = `access_refreshed_${refreshCount}`;
            return Response.json({
              access_token: validAccessToken,
              refresh_token: `refresh_v${refreshCount + 1}`,
              expires_in: 3600,
            });
          }
          if (grant === "client_credentials") {
            return Response.json({
              access_token: "cc_token_1",
              expires_in: 600,
              scope: body.get("scope") ?? "",
            });
          }
          return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
        }

        if (url.pathname === "/oauth/userinfo") {
          return Response.json({ sub: "user_42", name: "Alice", email: "alice@example.com" });
        }

        if (url.pathname === "/oauth/revoke") {
          return new Response(null, { status: 200 });
        }

        if (url.pathname === "/oauth/introspect" && req.method === "POST") {
          const body = new URLSearchParams(await req.text());
          const token = body.get("token");
          if (token === validAccessToken) {
            return Response.json({
              active: true,
              sub: "user_42",
              name: "Alice",
              aud: baseUrl,
              scope: "tools.read",
              exp: Math.floor(Date.now() / 1000) + 300,
            });
          }
          return Response.json({ active: false });
        }

        if (url.pathname === "/v1/tools") {
          catalogRequests++;
          const auth = req.headers.get("authorization");
          if (auth !== `Bearer ${validAccessToken}`) {
            return Response.json({ message: "unauthorized" }, { status: 401 });
          }
          const etag = `"${catalogVersion}"`;
          if (req.headers.get("if-none-match") === etag) {
            return new Response(null, { status: 304, headers: { etag } });
          }
          return Response.json(
            { version: catalogVersion, tools: enabledTools },
            { headers: { etag } },
          );
        }

        if (url.pathname.startsWith("/v1/tools/") && url.pathname.endsWith("/invoke")) {
          const auth = req.headers.get("authorization");
          if (auth !== `Bearer ${validAccessToken}`) {
            return Response.json({ message: "token expired" }, { status: 401 });
          }
          const toolName = decodeURIComponent(
            url.pathname.slice("/v1/tools/".length, -"/invoke".length),
          );
          if (!enabledTools.some((t) => t.name === toolName)) {
            return Response.json(
              { subtype: "tool_disabled", message: `Tool ${toolName} disabled by admin` },
              { status: 403 },
            );
          }
          const payload = (await req.json()) as { input: Record<string, unknown> };
          return Response.json({
            data: { tool: toolName, echoed: payload.input },
            meta: { catalogVersion },
          });
        }

        return new Response("Not Found", { status: 404 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    void server.stop(true);
  });

  it("discovers RFC 8414 metadata, registers via RFC 7591 Bearer header, logs in via device flow, and singleflights 401 refresh", async () => {
    const store = createMemoryStore();
    const oauth = createOAuth21Manager({
      namespace: "test-app",
      issuer: baseUrl,
      resource: baseUrl,
      scopes: ["tools.read", "tools.write"],
      store,
    });

    // RFC 7591 Dynamic Client Registration
    const registered = await oauth.register({ initialAccessToken: "init_reg_token" });
    expect(registered.clientId).toBe("dyn_client_1");

    // Device split-flow step 1 (--no-wait)
    const step1 = await oauth.login({ flow: "device", noWait: true });
    expect(step1.status).toBe("pending_device_authorization");
    if (step1.status !== "pending_device_authorization") throw new Error("unexpected");

    // Device split-flow step 2 (--device-code)
    const step2 = await oauth.login({ flow: "device", deviceCode: step1.device.device_code });
    expect(step2.status).toBe("authenticated");
    if (step2.status === "authenticated") {
      expect(step2.identity.subject).toBe("user_42");
      expect(step2.identity.name).toBe("Alice");
    }

    // Status reflects active OAuth session
    const st = await oauth.status();
    expect(st.authenticated).toBe(true);
    expect(st.subject).toBe("user_42");

    // Dynamic catalog + ETag cache + tool invocation + concurrent 401 singleflight refresh
    const catalog = createHttpCatalog({ baseUrl, cache: store, ttlMs: 60_000 });
    const runtime = createRuntime({ baseUrl, catalog, auth: oauth.resolver });

    const listed1 = await runtime.listTools();
    expect(listed1.tools.map((t) => t.name)).toEqual(["orders.list", "orders.delete"]);
    const afterFirstList = catalogRequests;

    // Second list within TTL hits local cache (0 extra HTTP calls!)
    await runtime.listTools();
    expect(catalogRequests).toBe(afterFirstList);

    // Explicit refresh sends If-None-Match and receives 304
    await runtime.listTools(undefined, { refresh: true });
    expect(catalogRequests).toBe(afterFirstList + 1);

    // Simulate server rotating valid token -> two concurrent invocations trigger 401, but refresh runs ONCE
    validAccessToken = "force_401";
    refreshCount = 0;
    const [r1, r2] = await Promise.all([
      runtime.invoke({ tool: "orders.list", input: { status: "paid" } }),
      runtime.invoke({ tool: "orders.list", input: { status: "unpaid" } }),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(refreshCount).toBe(1);

    // Admin disables orders.delete dynamically -> server returns 403 tool_disabled -> catalog cache invalidated!
    enabledTools = [enabledTools[0]!];
    catalogVersion = "v2";
    const disabledCall = await runtime.invoke({
      tool: "orders.delete",
      input: { id: "o_9" },
      confirmed: true,
    });
    expect(disabledCall.ok).toBe(false);
    if (!disabledCall.ok) expect(disabledCall.error.subtype).toBe("tool_disabled");

    // Next list reflects updated v2 catalog automatically
    const listed2 = await runtime.listTools();
    expect(listed2.version).toBe("v2");
    expect(listed2.tools.map((t) => t.name)).toEqual(["orders.list"]);

    // Logout clears session & revokes tokens
    const out = await oauth.logout();
    expect(out).toEqual({ cleared: true, revoked: true });
    expect((await oauth.status()).authenticated).toBe(false);
  });

  it("supports RFC 9728 Protected Resource Metadata and RFC 7662 Bearer Introspection", async () => {
    const meta = createProtectedResourceMetadata({
      resource: baseUrl,
      authorizationServers: [baseUrl],
      scopesSupported: ["tools.read"],
    });
    expect(meta.bearer_methods_supported).toEqual(["header"]);
    expect(buildWwwAuthenticateHeader(`${baseUrl}/.well-known/oauth-protected-resource`)).toContain(
      'resource_metadata="',
    );

    const req = new Request(`${baseUrl}/mcp`, {
      headers: { authorization: `Bearer ${validAccessToken}` },
    });
    expect(extractBearerToken(req)).toBe(validAccessToken);

    const verifier = createIntrospectionVerifier({
      introspectionEndpoint: `${baseUrl}/oauth/introspect`,
      expectedResource: baseUrl,
    });
    const identity = await verifier(validAccessToken);
    expect(identity?.subject).toBe("user_42");
    expect(await verifier("wrong_token")).toBeNull();
  });
});
