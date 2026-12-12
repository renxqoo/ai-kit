# `ai-kit` Architecture

`ai-kit` is a Bun-native, strictly layered SDK that exposes a single tool contract across **CLI**, **Local stdio MCP**, and **Remote Streamable HTTP MCP**, with OAuth 2.1 authentication and account-scoped dynamic tool catalogs.

## Layering & Unidirectional Dependencies

All imports flow strictly downward (`L4 -> L3 -> L2 -> L1`), with zero circular dependencies and zero hidden `Symbol` channels:

```text
L4 Adapters (I/O boundary)
  ├── @ai-kit/cli   (argv/JSON input, stdout/stderr envelopes, exit codes, auth/tools/describe/mcp)
  └── @ai-kit/mcp   (StdioServerTransport + WebStandardStreamableHTTPServerTransport, Direct/Adaptive/Meta-Tool, RFC 9728)

L3 Runtime & Domain Services (pure async, no process.stdout/exitCode/env globals)
  ├── runtime/      (ToolEngine: catalog & invoke 401 refresh, WritePolicy, same-origin Bearer guard, 4 hooks)
  ├── catalog/      (HttpCatalog with generation-fenced ETag cache, local + remote merging, binding validation)
  └── auth/         (OAuth 2.1 RFC 8414/8628/7591/8707/9728/7009 client, local session manager, Introspection & JWKS verifiers)

L2 Core Contracts & Transport
  ├── tool/         (ToolDescriptor, defineTool(Zod), JSON Schema/Zod validation, safe redaction, search)
  └── http/         (GatewayHttpClient: timeout, AbortSignal cancellation, bounded reads, redirect guard, error mapping)

L1 Infrastructure Primitives (zero business/protocol knowledge)
  ├── errors/       (8 typed error categories + CLI exit code mapping; zero outbound imports)
  └── store/        (TransactionalStore, MemoryStore, LruCacheStore; isolated `@ai-kit/core/store-local` for FileStore + bun:sqlite)
```

## Key Design Invariants

1. **Zero local-storage leakage into Remote HTTP MCP**: `@ai-kit/mcp` and `examples/remote-mcp-server` import strictly from stateless subpaths (`@ai-kit/core/errors`, `@ai-kit/core/store`, `@ai-kit/core/auth-bearer`, `@ai-kit/core/catalog`, `@ai-kit/core/runtime`), so `bun:sqlite` and `node:fs` local stores are never loaded in multi-tenant servers.
2. **Race-free per-request auth**: CLI / Local MCP inject `LocalOAuthResolver` (singleflight 401 refresh with refcounted abort isolation); Remote HTTP MCP delivers per-request `AuthResolver` via `@modelcontextprotocol/sdk`'s `extra.authInfo` (zero shared mutable session auth slot).
3. **Strict OAuth 2.1 security**: RFC 8414 §3.3 issuer verification, HTTPS/loopback URL enforcement, RFC 8707 mandatory `aud` check when `expectedResource` is configured, unique principal subject requirement (no shared fallback string), constant-time loopback `state` validation, and same-origin Bearer token forwarding.
4. **Adaptive MCP tool exposure**: `mode: "adaptive"` (default) exposes direct tools when `<= 25` tools are active for the account (with `notifications/tools/list_changed`), and automatically switches to 3 O(1)-context meta-tools (`search_tools`, `describe_tool`, `invoke_tool`) when `> 25`.
5. **Write-safety & redaction**: `--dry-run` is rejected unless `policy.dryRun === true` and never executes non-GET REST mutations; sensitive JSON Pointer fields are redacted before validation so `plugin.onError` never observes raw secrets.
