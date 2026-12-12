# ai-kit

A lean, Bun-native SDK for exposing business APIs consistently across **CLI (+ usage Skill)**, **Local stdio MCP**, and **Remote Streamable HTTP MCP**, with latest **OAuth 2.1** authentication and **account-scoped dynamic tool catalogs**.

## Workspace Packages

| Package                                           | Role                                                                                                                                                                  |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/core`](packages/core) (`@ai-kit/core`) | Stateless tool runtime, Zod/JSON Schema validation, WritePolicy, HTTP client, OAuth 2.1 (RFC 8414/8628/7591/8707/9728/7009), and ETag dynamic catalog                 |
| [`packages/cli`](packages/cli) (`@ai-kit/cli`)    | Thin agent-native CLI adapter (`auth`, `tools`, `describe`, `mcp`, arbitrary-depth routing, JSON envelopes, deterministic exit codes)                                 |
| [`packages/mcp`](packages/mcp) (`@ai-kit/mcp`)    | Local `stdio` MCP and multi-tenant Remote Streamable HTTP MCP (`Bun.serve`), Adaptive Direct / Meta-Tool modes (`<= 25` direct + `list_changed`, `> 25` 3 meta-tools) |
| [`examples/`](examples)                           | Four runnable zero-hardcoding examples: `full-e2e-demo` (self-contained OAuth 2.1 + Gateway + CLI + Remote MCP), `static-cli`, `gateway-cli`, `remote-mcp-server`     |
| [`skills/`](skills)                               | Two standalone Markdown guides: `ai-kit-cli` (agent usage) and `ai-kit-builder` (SDK authoring)                                                                       |

## Development (Pure Bun Toolchain)

```bash
bun install
bun check        # TypeScript typecheck
bun lint         # Lint
bun fmt --check  # Format check
bun test         # Unit & integration tests
bun run verify   # Run all checks
```

Compile a standalone native CLI binary:

```bash
bun compile examples/static-cli/src/index.ts --outfile ./dist/demo-cli
./dist/demo-cli tools --json
./dist/demo-cli hello greet Alice --excited --json
```

See [docs/architecture.md](docs/architecture.md) and [docs/gateway-contract.md](docs/gateway-contract.md) for architecture boundaries and gateway protocol details.
