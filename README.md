# ai-kit

A lean, Bun-native SDK for exposing business APIs consistently across **CLI (+ usage Skill)**, **Local stdio MCP**, and **Remote Streamable HTTP MCP**, with latest **OAuth 2.1** authentication and **account-scoped dynamic tool catalogs**.

## Try it locally

From the repository root, run the complete demo with a temporary local gateway. It handles sign-in, reads, write previews, confirmation, MCP, and cleanup automatically.

```bash
bun install
bun run demo
```

For a single command without a server or account, try the [static example](examples/static-cli/src/index.ts).

```bash
bun examples/static-cli/src/index.ts hello greet Alice --excited false
bun examples/static-cli/src/index.ts notes create --help
bun examples/static-cli/src/index.ts notes create --title Weekend --body "Visit the park" --dry-run
```

## Build a CLI

In a Bun workspace that depends on `@ai-kit/cli` and `zod`, define a local tool and pass it directly to `createCli`.

```ts
import { createCli, defineTool } from "@ai-kit/cli";
import * as z from "zod";

const greet = defineTool({
  name: "hello.greet",
  input: z.object({ name: z.string() }),
  positionalArgs: ["name"],
  run: (_, { name }) => ({ data: { greeting: `Hello, ${name}!` } }),
});

await createCli({ name: "demo", tools: [greet] }).run();
```

For an [OAuth gateway](examples/gateway-cli/src/index.ts), use the same CLI for login, discovery and execution.

```ts
import { createGatewayCli } from "@ai-kit/cli";

await createGatewayCli({
  name: "company",
  gateway: "https://api.example.com",
  oauth: { clientId: "your-registered-client" },
}).run();
```

Replace the URL and client ID with your provider's settings. The gateway defaults to acting as both issuer and resource. Set `oauth.issuer` for a separate identity provider. If your provider supports dynamic registration, you can omit the client ID and run `company auth register` before `company auth login`. Local state lives under `~/.ai-kit/cli-<name>` unless you pass `stateDir` or a transactional `store`. Add `tools` for hybrid mode.

Both shortcuts expose `app.runtime`, use version `0.0.0` when omitted, and load stdio MCP on the `mcp` command. Set `mcp: false` to disable it. Existing `createCli({ name, runtime })` callers can enable it with `mcp: true` or supply `startStdioMcp`.

## Common tasks

| Goal                                                      | Command                                            |
| --------------------------------------------------------- | -------------------------------------------------- |
| Find commands and inspect their parameters in one request | `company tools orders --verbose --json`            |
| Check valid choices, defaults and examples                | `company orders list --help`                       |
| Collect up to 5 pages with the same filters               | `company orders list --status paid --all=5 --json` |
| Start local MCP using the CLI session                     | `company mcp`                                      |

Use a positional argument or its named flag once. Array flags can repeat. Booleans accept `--excited`, `--excited false`, `--excited=false` and `--no-excited` when available. Use `--` before a literal positional value such as `false` after a boolean flag. A separated `--dry-run false` is rejected to prevent accidental execution. Review previews before explicitly confirming writes.

For read tools that declare a string `nextToken` and return paginated arrays, `--all` follows up to 50 pages. Use `--all=N` for a limit from 1 to 100. If `meta.pagination.complete` is false, continue with the same filters and `--next-token`. A tool's own `--all` field takes precedence. See the [interactive demo](examples/full-e2e-demo/README.md) for a working gateway.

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
