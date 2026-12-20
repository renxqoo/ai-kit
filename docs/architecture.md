# `ai-kit` Architecture

`ai-kit` is a Bun-native, layered SDK that exposes a single tool contract across **CLI**, **Local stdio MCP**, and **Remote Streamable HTTP MCP**, with OAuth 2.1 authentication and account-scoped dynamic tool catalogs. See [invariants and regression evidence](invariants.md) for the assumptions, counterexamples and executable checks behind this design.

The SDK ships as one npm package, `@myriosx/toolkit`. The root re-exports the core, CLI and MCP modules. Import `@myriosx/toolkit/cli` to defer MCP loading until the stdio command runs. Stateless servers import `@myriosx/toolkit/mcp` and narrow `@myriosx/toolkit/core/*` entries. Subpaths control the code loaded, while installation includes all three modules.

## Layering & Unidirectional Dependencies

First-party runtime imports stay within a layer or flow downward (`L4 -> L3 -> L2 -> L1`). The build graph check rejects cycles.

```text
L4 Adapters (I/O boundary)
  ├── @myriosx/toolkit/cli   (argv/JSON input, stdout/stderr envelopes, exit codes, auth/tools/describe/mcp)
  └── @myriosx/toolkit/mcp   (StdioServerTransport + WebStandardStreamableHTTPServerTransport, Direct/Adaptive/Meta-Tool, RFC 9728)

L3 Runtime & Domain Services (pure async, no process.stdout/exitCode/env globals)
  ├── runtime/      (ToolEngine: catalog & invoke 401 refresh, WritePolicy, same-origin Bearer guard, invocation hooks)
  ├── catalog/      (HttpCatalog with generation-fenced ETag cache, local + remote merging, binding validation)
  └── auth/         (OAuth 2.1 RFC 8414/8628/7591/8707/9728/7009 client, local session manager, Introspection & JWKS verifiers)

L2 Core Contracts & Transport
  ├── tool/         (ToolDescriptor, defineService(JSON Schema), defineTool(Zod), JSON Schema/Zod validation, safe redaction, search)
  └── http/         (GatewayHttpClient: timeout, AbortSignal cancellation, bounded reads, redirect guard, error mapping)

L1 Infrastructure Primitives (zero business/protocol knowledge)
  ├── errors/       (8 typed error categories + CLI exit code mapping; zero outbound imports)
  └── store/        (shared transaction logic, MemoryStore, LruCacheStore, isolated `@myriosx/toolkit/core/store-local` for FileStore + bun:sqlite)
```

## Key Design Invariants

1. **Remote build boundary.** First-party runtime imports in `@myriosx/toolkit/mcp` and `examples/remote-mcp-server` use stateless core subpaths. The remote example excludes local storage, `OAuth21Client` and the local `defineTool` schema compiler. The third-party MCP SDK itself uses Zod.
2. **Race-free per-request auth**: CLI / Local MCP inject `LocalOAuthResolver` (singleflight 401 refresh with refcounted abort isolation); Remote HTTP MCP delivers per-request `AuthResolver` via `@modelcontextprotocol/sdk`'s `extra.authInfo` (zero shared mutable session auth slot).
3. **Strict OAuth 2.1 security**: RFC 8414 §3.3 issuer verification, HTTPS/loopback URL enforcement, RFC 8707 mandatory `aud` check when `expectedResource` is configured, unique principal subject requirement (no shared fallback string), constant-time loopback `state` validation, and same-origin Bearer token forwarding.
4. **Adaptive MCP tool exposure**: `mode: "adaptive"` (default) exposes direct tools when `<= 25` tools are active for the account (with `notifications/tools/list_changed`), and automatically switches to 3 O(1)-context meta-tools (`search_tools`, `describe_tool`, `invoke_tool`) when `> 25`.
5. **Write-safety & redaction**: `--dry-run` is rejected unless `policy.dryRun === true` and never executes non-GET REST mutations; sensitive JSON Pointer fields are redacted before validation so `plugin.onError` never observes raw secrets.

## Service boundary

[Service adapters](operations.md) translate project-specific operations into ordinary local tools. `defineService` compiles an explicit list of JSON Schema operations at registration. Its dispatcher receives the original operation metadata, validated input and execution context. An adapter can call any client. Each public descriptor contains only tool fields. Neither CLI nor MCP routes on provider metadata. `defineTool` and `defineTask` share the same descriptor builder. The `@myriosx/toolkit/core/tool-contract` entry supports JSON Schema bindings without loading the Zod compiler.

A provider with a changing tool list implements `CatalogProvider` and `RemoteInvoker`. Local and remote execution share the same context for trace, channel, progress and cancellation. The remote invoker additionally receives the catalog version. Service names, provider status conventions and business workflows belong in the project.

## CLI setup and discovery

- `createCli({ name, tools })` builds a local runtime. `createGatewayCli({ name, gateway, oauth })` shares one store and OAuth manager between CLI and stdio. The default session namespace includes the application, gateway, issuer, resource and configured client ID. Both shortcuts load the MCP adapter on demand. Passing a prebuilt runtime keeps stdio opt-in.
- The HTTP catalog supplies a default gateway URL and transport for invocations. Runtime overrides take precedence. The CLI adapter owns bounded pagination and never follows a cursor on a write. See [the pagination argument](invariants.md#cli-inputs-and-pagination).
- CLI `tools --verbose --json` and MCP `search_tools` with `verbose: true` return complete matching descriptors from the same listing used for summaries. This avoids separate lookups for each result.

## Discovery and execution

The CLI and MCP adapters translate inputs and render results. They pass the selected descriptor, catalog version and any offline error to the runtime. The runtime validates the business input, checks write controls, runs hooks and chooses a local handler or a gateway invocation. Each catalog operation can retry once on a 401. Execution checks cancellation and authorization on every attempt. [Write retries](operations.md#retrying-after-a-401) require explicit provider support and a mandatory idempotency key.

- `selectFromCatalog` owns the decision to revalidate a missing route. An ordinary cache hit can trigger one forced read on a miss. A fresh result ends lookup. After a failed revalidation a stale list can still supply known tools. A missing entry propagates the original error.
- The CLI returns exit code 3 when a required login is missing. Group help, command routing and MCP discovery can opt into `allowOffline`. When no usable remote snapshot exists, the fallback lists only local tools explicitly marked `requireAuth: false`. A rejected login leaves the diagnostic tool's identity empty. A network outage preserves a successfully resolved identity.
- CLI routing gives priority to built-in commands. For a conflicting prefix use the dotted spelling, such as `tools.list`. A leading `--tool <canonical-name>` selects one exact tool even for a single word such as `--tool tools`. CLI help and flag parsing follow the same root references and intersections. Use JSON for branch-specific fields.
- MCP direct names replace dots with underscores. Custom providers that supply literal underscores use a separate escaped namespace. Clients should refresh `tools/list` after upgrading and always use its published names.
- Direct MCP writes reserve `_dryRun`, `_confirm` and `_idempotencyKey`. For collisions, closed composition branches, whole-object equality constraints or recursion to the root, `tools/list` can advertise a required business object alongside the controls. Its name starts at `input` and gains leading underscores until unique. Clients should follow the published schema. Meta invocation already uses a separate `input` object.
- A stateful HTTP session stays busy through active POSTs, including SSE output. Its idle interval starts when its final POST completes. A standalone notification subscription does not prevent idle expiry.
- Split device login stores requested scopes and expiry under a digest of the device code. A resumed login takes that entry when the exchange succeeds. Expired pending entries are pruned during updates. A scope returned by the provider takes precedence.
