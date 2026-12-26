---
name: ai-kit-builder
description: Build agent-native CLI + Local MCP + Remote Streamable HTTP MCP tools using the @myriosx/toolkit/core, @myriosx/toolkit/cli, and @myriosx/toolkit/mcp Bun SDKs. Use when binding existing clients, RPC services or company HTTP APIs, connecting an OAuth 2.1 dynamic tool gateway, or adding typed local extension tools.
---

# Building Tools with `ai-kit`

Deliver a clean, zero-hardcoding, Bun-native tool package that exposes one tool definition consistently across CLI, Local stdio MCP, and Remote Streamable HTTP MCP.

## Architecture Rules (Must Follow)

1. **Strict layering**: keep business logic and provider-specific mappings inside the project’s handlers or service adapters. Never write directly to `process.stdout` or mutate `process.exitCode` inside tool logic.
2. **Zero hardcoded tenant/company constants in reusable code**: pass `baseUrl`, `issuer`, `clientId`, `stateDir`, and `name`/`version` explicitly via config or entry-point env vars.
3. **Choose the smallest mode that fits**:
   - **Existing client**: use `defineTool` for individual methods or `defineService({ namespace, operations, invoke })` for an explicit list of JSON Schema operations with read/write policies. Spread the returned tools into the list. Keep provider method names in the adapter. A gateway, OAuth and HTTP are optional. For a changing catalog, supply `catalog` and `invoker` to `createRuntime`.
   - **Static SDK Mode**: pass local tools to `createCli({ name, tools, plugins })`. For custom HTTP settings, supply `runtime: createRuntime({ baseUrl, tools, plugins })`.
   - **Dynamic Gateway Mode**: connect to an OAuth 2.1 gateway exposing `GET /v1/tools` + `POST /v1/tools/:name/invoke` using `createGatewayCli({ name, gateway, oauth })` (local) or `createIntrospectionVerifier` (remote HTTP MCP).
   - **Hybrid Mode**: pass `tools` to `createGatewayCli`, or both `catalog` and `tools` to `createRuntime` so local-only commands coexist with dynamic remote tools.

## Step-by-Step Implementation

### 1. Define Static/Local Tools (when needed)

```ts
import { defineTool } from "@myriosx/toolkit/core";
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

Map provider-specific response semantics explicitly with `resolveOutcome` or `createGatewayInvoker({ mapResponse })`. For asynchronous work, spread `...defineTask({ name, input, start, status, cancel })` into your tool list. Check permissions on each task ID. Only offer cancellation when supported. The wait tool reports the terminal result. Use `beforeInvoke` for access checks and `onSettled` for best-effort audit events. Scope any `runIdempotent` receipts to the principal and resource and enforce deduplication at the provider.

Give every gateway tool an explicit read or write policy. Enable `retryOn401: true` only with `idempotency: "required"` and guaranteed upstream deduplication. The runtime rechecks `beforeInvoke` on each retry.

### 2. When the service uses OAuth 2.1 (RFC 8414 / 8628 / 7591 / 8707 / 9728)

- **CLI + Local stdio MCP**: use `createGatewayCli({ name, gateway, stateDir, oauth: { clientId, scopes }, mcp: stdioMcp() })` from `@myriosx/toolkit/cli`. Configure `oauth.issuer` if separate. The returned app exposes `runtime` and `authManager`. Keep the prior `stateDir` and `oauth.namespace` when migrating a known gateway.
- **Remote Streamable HTTP MCP**: never use `createFileStore`! Use `createLruCacheStore()` for `createHttpCatalog`, pass `oauth: { resource, authorizationServers, verifyBearer }` into `createHttpMcpHandler`, and serve with `Bun.serve({ fetch: mcp.fetch })`.
- If a gateway does not expose `/.well-known/oauth-authorization-server`, pass explicit `endpoints` to `createOAuth21Manager`.

### 3. Expose CLI + Both MCP Transports

- CLI-only apps use `createCli` or `createGatewayCli` from `@myriosx/toolkit/cli` with no MCP dependencies. For local stdio, add `@modelcontextprotocol/sdk@^1.32.2`, `jsonc-parser@^3.3.1` and `smol-toml@^1.9.1`. Import `stdioMcp` from `@myriosx/toolkit/mcp/cli` and pass `mcp: stdioMcp()`. Import MCP server and client APIs from `@myriosx/toolkit/mcp`.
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

For native distribution in this repository, run `bun run package:cli ./src/index.ts` on each target platform. Check the archive checksum, unpack into a fresh directory and verify the installed copy with an isolated home directory.

```bash
./<bin> --install --dir "$HOME/bin"
"$HOME/bin/<bin>" --version
"$HOME/bin/<bin>" tools --json
# When stdio is enabled
"$HOME/bin/<bin>" mcp config
```
