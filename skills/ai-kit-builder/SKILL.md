---
name: ai-kit-builder
description: Build agent-native CLI + Local MCP + Remote Streamable HTTP MCP tools using the @ai-kit/core, @ai-kit/cli, and @ai-kit/mcp Bun SDKs. Use when wrapping company HTTP APIs, connecting an OAuth 2.1 dynamic tool gateway, or adding typed local extension tools.
---

# Building Tools with `ai-kit`

Deliver a clean, zero-hardcoding, Bun-native tool package that exposes one tool definition consistently across CLI, Local stdio MCP, and Remote Streamable HTTP MCP.

## Architecture Rules (Must Follow)

1. **Strict layering**: keep all business logic inside `defineTool` handlers or gateway adapters (`@ai-kit/core`). Never write directly to `process.stdout` or mutate `process.exitCode` inside tool logic.
2. **Zero hardcoded tenant/company constants in reusable code**: pass `baseUrl`, `issuer`, `clientId`, `stateDir`, and `name`/`version` explicitly via config or entry-point env vars.
3. **Choose the smallest mode that fits**:
   - **Static SDK Mode**: pass local tools to `createCli({ name, tools })`. For custom HTTP settings or plugins, supply `runtime: createRuntime({ baseUrl, tools, plugins })`.
   - **Dynamic Gateway Mode**: connect to an OAuth 2.1 gateway exposing `GET /v1/tools` + `POST /v1/tools/:name/invoke` using `createGatewayCli({ name, gateway, oauth })` (local) or `createIntrospectionVerifier` (remote HTTP MCP).
   - **Hybrid Mode**: pass `tools` to `createGatewayCli`, or both `catalog` and `tools` to `createRuntime` so local-only commands coexist with dynamic remote tools.

## Step-by-Step Implementation

### 1. Define Static/Local Tools (when needed)

```ts
import { defineTool } from "@ai-kit/core";
import * as z from "zod";

export const cancelOrder = defineTool({
  name: "orders.cancel",
  description: "Cancel a pending order",
  input: z.object({
    orderId: z.string().min(1).describe("Order ID"),
    reason: z.string().optional(),
  }),
  policy: {
    mode: "write",
    confirmation: "required",
    idempotency: "required",
    dryRun: true,
    sensitiveFields: ["/reason"],
  },
  async run(ctx, input) {
    const res = await ctx.http.post(`/orders/${encodeURIComponent(input.orderId)}/cancel`, {
      reason: input.reason,
    });
    return { data: res.data as Record<string, unknown> };
  },
});
```

### 2. Wire OAuth 2.1 (RFC 8414 / 8628 / 7591 / 8707 / 9728)

- **CLI + Local stdio MCP**: use `createGatewayCli({ name, gateway, stateDir, oauth: { clientId, scopes } })` from `@ai-kit/cli`. Configure `oauth.issuer` if separate. The returned app exposes `runtime` and `authManager`. Keep the prior `stateDir` and `oauth.namespace` when migrating a known gateway.
- **Remote Streamable HTTP MCP**: never use `createFileStore`! Use `createLruCacheStore()` for `createHttpCatalog`, pass `oauth: { resource, authorizationServers, verifyBearer }` into `createHttpMcpHandler`, and serve with `Bun.serve({ fetch: mcp.fetch })`.
- If a gateway does not expose `/.well-known/oauth-authorization-server`, pass explicit `endpoints` to `createOAuth21Manager`.

### 3. Expose CLI + Both MCP Transports

- **CLI + Local stdio MCP**: the tools and gateway shortcuts include stdio by default. For an existing runtime use `createCli({ name, version, runtime, authManager, mcp: true })`. Provide `startStdioMcp` for custom server options.
- **Remote HTTP MCP**: wire `createHttpMcpHandler({ name, version, runtime, mode: "adaptive", adaptiveThreshold: 25, oauth })`.
  - Use `stateful: false` (default) for stateless horizontal scaling.
  - Enable `stateful: true` when pushing `notifications/tools/list_changed` via `mcp.notifyToolsChanged(identity)`.

### 4. Verify with Bun Toolchain

Always run the full Bun gate before handoff:

```bash
bun check
bun lint
bun fmt --check
bun test
```

For standalone CLI distribution, verify binary compilation:

```bash
bun compile ./src/index.ts --outfile ./dist/<bin>
./dist/<bin> --version
./dist/<bin> tools --json
```
