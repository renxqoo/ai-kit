# `ai-kit` Architecture

`ai-kit` is a Bun-native, layered SDK that exposes a single tool contract across **CLI**, **Local stdio MCP**, and **Remote Streamable HTTP MCP**, with OAuth 2.1 authentication and account-scoped dynamic tool catalogs. See [invariants and regression evidence](invariants.md) for the assumptions, counterexamples and executable checks behind this design.

The SDK ships as one npm package, `@myriosx/toolkit`. Its root exports the core and CLI. Both work without the three optional MCP peers. The CLI accepts an adapter through its own interface and has no imports from the MCP implementation, including type imports. `@myriosx/toolkit/mcp/cli` supplies `stdioMcp()` and lazily loads the relevant handler. `@myriosx/toolkit/mcp` supplies clients and servers. A client or server needs only the protocol SDK. Desktop configuration commands also use JSONC and TOML parsers.

## Layering & Unidirectional Dependencies

First-party runtime imports stay within a layer or flow downward (`L4 -> L3 -> L2 -> L1`). The build graph check rejects cycles.

```text
L4 Adapters (I/O boundary)
  ├── @myriosx/toolkit/cli   (argv/JSON input, stdout/stderr envelopes, exit codes, auth/tools/describe/mcp)
  └── @myriosx/toolkit/mcp   (StdioServerTransport + WebStandardStreamableHTTPServerTransport, Direct/Adaptive/Meta-Tool, RFC 9728)

L3 Runtime & Domain Services (pure async, no process.stdout/exitCode/env globals)
  ├── runtime/      (local and remote discovery, identity refresh, execution policy, HTTP context, hooks)
  ├── catalog/      (HttpCatalog with generation-fenced ETag cache, route lookup, binding validation)
  └── auth/         (OAuth 2.1 RFC 8414/8628/7591/8707/9728/7009 client, local session manager, Introspection & JWKS verifiers)

L2 Core Contracts & Transport
  ├── tool/         (ToolDescriptor, defineService(JSON Schema), defineTool(Zod), Ajv 2020-12 input validation and Zod transforms, safe redaction, search)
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

## Transport and output

The [bounded transport](../toolkit/src/core/http/transport.ts) owns the deadline for each HTTP request and [body read](../toolkit/src/core/http/response.ts). Gateway, OAuth, introspection and key discovery use that transport. Each protocol decodes its own response. The [error classifier](../toolkit/src/core/http/errors.ts) preserves an explicit retry veto. State changes after a 401 are handled in the runtime.

The [output snapshot](../toolkit/src/core/runtime/output.ts) fixes the JSON value seen by callers and stored receipts. The CLI and MCP share the [tool summary](../toolkit/src/core/tool/search.ts). The CLI also includes the source of each tool.

## Service boundary

The [schema compiler](../toolkit/src/core/tool/schema-compiler.ts) checks registration and catalog input, then compiles each distinct schema with Ajv. A weak registration cache and a bounded content cache reuse compiled programs. A changed schema produces a different key. A CLI candidate resolves references in its parent resource. File handles remain process-local and only the private validation copy accepts them. See [Ajv schema management](https://ajv.js.org/guide/managing-schemas.html).

[Service adapters](operations.md) translate project-specific operations into ordinary local tools. `defineService` compiles an explicit list of JSON Schema operations at registration. Its dispatcher receives the original operation metadata, validated input and execution context. An adapter can call any client. Each public descriptor contains only tool fields. Neither CLI nor MCP routes on provider metadata. `defineTool` and `defineTask` share the same descriptor builder. The `@myriosx/toolkit/core/tool-contract` entry supports JSON Schema bindings without loading the Zod compiler.

A provider with a changing tool list implements `CatalogProvider` and `RemoteInvoker`. Local and remote execution share the same context for trace, channel, progress and cancellation. The remote invoker additionally receives the catalog version. Service names, provider status conventions and business workflows belong in the project.

[OpenAPI import](../toolkit/src/core/tool/openapi.ts) resolves selected operations at registration and passes them to [the HTTP service adapter](../toolkit/src/core/tool/http-service.ts). The [document resolver](../toolkit/src/core/tool/openapi-documents.ts) scopes references to their owning files. Form schemas receive separate local definitions so that array constraints and file conversions cannot change a JSON parameter referencing the same source. Each registration has an ordinary local descriptor and a private binding. Local services and remote gateway bindings share [REST request preparation](../toolkit/src/core/tool/rest.ts), including path substitution and redacted previews. Query strings and URL-encoded bodies use [one field encoder](../toolkit/src/core/http/encoding.ts). [Body encoding](../toolkit/src/core/tool/rest-body.ts) checks uploads in preview mode and builds the actual bytes or multipart parts during execution. Local CLI flags and the SDK's `uploadFile` helper create process-local file references. The [upload writer](../toolkit/src/core/tool/upload-body.ts) pulls bounded segments from these sources for raw or multipart requests. The [XML encoder](../toolkit/src/core/tool/openapi-xml.ts) compiles element and attribute mappings privately, preserving the JSON Schema seen by clients. The runtime supplies the HTTP client and owns the per-invocation retry budget. The stateless runtime entry has no dependency on the file reader, YAML parser or Zod compiler.

## CLI setup and discovery

The [argument parser](../toolkit/src/cli/argv.ts) routes commands and combines [named flags](../toolkit/src/cli/flags.ts), positional arguments and [document input](../toolkit/src/cli/input.ts). Help and [value conversion](../toolkit/src/cli/coercion.ts) share [field analysis](../toolkit/src/cli/fields.ts). Each parse or help render has its own cache. Aliases use the canonical field name, and array items reuse one schema after the final tuple position.

- `createCli({ name, tools })` builds a local runtime. `createGatewayCli({ name, gateway, oauth })` builds one store and OAuth manager. When `mcp: stdioMcp()` is configured, the stdio adapter shares that runtime and identity. The default session namespace includes the application, gateway, issuer, resource and configured client ID.
- The HTTP catalog supplies a default gateway URL and transport for invocations. Runtime overrides take precedence. The CLI adapter owns bounded pagination and never follows a cursor on a write. See [the pagination argument](invariants.md#cli-inputs-and-pagination).
- CLI `tools --verbose --json` and MCP `search_tools` with `verbose: true` use the same listing as summaries. MCP filters before slicing a page, then returns full descriptors only for that page. A stateless cursor binds the offset to the catalog version, query, group and ordered matching names. Each page uses the caller's current listing. [Search pagination](operations.md#page-through-mcp-tool-search) indexes ordered matches and reuses their cursor digest. Frozen arrays with frozen search fields share up to 16 recent queries per live listing. Versions and filters participate in the key. Mutable listings and keys over 2,048 characters bypass the cache. A weak reference lets the index expire with the listing.

## MCP routing

The [bridge](../toolkit/src/mcp/bridge.ts) owns the SDK handlers and chooses the exposure mode for the caller's catalog. [Direct tools](../toolkit/src/mcp/direct.ts) and [meta tools](../toolkit/src/mcp/meta.ts) each keep schema publication and argument parsing together. They share a [call contract](../toolkit/src/mcp/call.ts) that carries the selected listing into execution and formats results. Authentication, cancellation and progress callbacks belong to one request.

The [HTTP controller](../toolkit/src/mcp/http.ts) routes requests and owns shutdown. [Access checks](../toolkit/src/mcp/http-access.ts) run before session lookup. The [session pool](../toolkit/src/mcp/sessions.ts) tracks active calls and idle expiry. The [transport](../toolkit/src/mcp/transport.ts) releases a POST when its JSON response is ready or its event stream ends. See [adapter and runtime contracts](invariants.md#adapter-and-runtime-contracts) for the lifecycle checks.

## Discovery and execution

The CLI and MCP adapters translate inputs and render results. They pass the selected descriptor, catalog version and any offline error to the runtime. Within the runtime, [discovery](../toolkit/src/core/runtime/discovery.ts) merges local registrations with the remote catalog. The [engine](../toolkit/src/core/runtime/engine.ts) validates the business input, checks write controls, runs hooks and chooses a local handler or a gateway invocation.

Catalog lookups and execution share [identity resolution and a single 401 retry](../toolkit/src/core/runtime/identity.ts) per operation. Each execution attempt checks cancellation and authorization and gets a [fresh HTTP context](../toolkit/src/core/runtime/context.ts) bound to its identity and signal. [Write retries](operations.md#retrying-after-a-401) require explicit provider support and a mandatory idempotency key.

After all `afterInvoke` hooks finish, the runtime copies `data` and `meta` directly into a JSON snapshot before reporting success. It visits each property with its original key, applies `toJSON`, rejects cycles on the active path and copies shared references independently. SDK, CLI and MCP consume that snapshot. A serialization failure takes the normal `onError` and `onSettled` failure path outside the retry loop.

- `selectFromCatalog` owns the decision to revalidate a missing route. For a custom catalog the runtime validates each `list` snapshot, rejects duplicate remote names before merging and derives lookup and search from that listing. Implementations must expose every discoverable tool through `list`. An ordinary cache hit can trigger one forced read on a miss. A fresh result ends lookup. After a failed revalidation a stale list can still supply known tools. A missing entry propagates the original error.
- The CLI returns exit code 3 when a required login is missing. Group help, command routing and MCP discovery can opt into `allowOffline`. When no usable remote snapshot exists, the fallback lists only local tools explicitly marked `requireAuth: false`. A rejected login leaves the diagnostic tool's identity empty. A network outage preserves a successfully resolved identity.
- CLI routing gives priority to built-in commands. For a conflicting prefix use the dotted spelling, such as `tools.list`. A leading `--tool <canonical-name>` selects one exact tool even for a single word such as `--tool tools`. CLI help and flag parsing follow the same root references and intersections. Use JSON for branch-specific fields.
- MCP direct names replace dots with underscores. Custom providers that supply literal underscores use a separate escaped namespace. Clients should refresh `tools/list` after upgrading and always use its published names.
- Direct MCP writes reserve `_dryRun`, `_confirm` and `_idempotencyKey`. A control can change a property count, violate a name restriction, match a field pattern or trigger a dependency. In these cases, as with field collisions, closed branches, whole-object equality or recursion to the root, `tools/list` can advertise a required business object alongside the controls. Its name starts at `input` and gains leading underscores until unique among declared names. The wrapper relocates local schema pointers under that property so other toolkit clients can import recursive inputs. Clients should follow the published schema. Meta invocation already uses a separate `input` object.
- A stateful HTTP session stays busy through active POSTs, including SSE output. Its idle interval starts when its final POST completes. A standalone notification subscription does not prevent idle expiry.
- Split device login stores requested scopes and expiry under a digest of the device code. A resumed login takes that entry when the exchange succeeds. Expired pending entries are pruned during updates. A scope returned by the provider takes precedence.
