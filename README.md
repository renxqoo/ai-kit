# @myriosx/toolkit

Expose functions, existing clients and service APIs through **CLI**, **local stdio MCP** and **remote Streamable HTTP MCP**. Register operations once and share validation, execution policies and results across the three interfaces. HTTP gateways, dynamic catalogs and OAuth are optional.

Install the SDK with `npm install @myriosx/toolkit`. The [package guide](toolkit/README.md) shows how to use the root entry and the `/core`, `/cli` and `/mcp` subpaths. All ship in the same package.

See [how to connect a service](docs/operations.md) or try the local library without a server.

```sh
bun install
bun run services text hex "Hello"
bun run services mcp config
```

## Try MCP

Run `bun run services mcp test` to launch a local stdio server and check tool discovery. See the [MCP guide](docs/mcp.md) for a runnable client and server, desktop configuration, importing existing MCP tools, live multi-server catalogs, resources, prompts and load testing.

## Use an existing API without writing code

From this checkout, import a local OpenAPI document with operation IDs and a concrete server URL. Use `init --base-url <url>` to supply the server yourself.

```sh
bun run ai-kit init
bun run ai-kit add ./openapi.yaml
bun run ai-kit tools
bun run ai-kit doctor
```

For protected APIs, supply `init --base-url <url>` and [configure project login](docs/cli.md#project-login). Run `bun run ai-kit auth login` and `bun run ai-kit auth status`. The CLI and local MCP server share saved sessions and the active account.

Run `bun run ai-kit mcp test` to check the configured APIs over stdio. Use `bun run ai-kit mcp config --client codex` to print the client settings. [Start an MCP project without writing code](docs/cli.md#run-the-project-as-an-mcp-server).

For `GET /users/{id}`, try `bun run ai-kit users get 42 --json`. The [CLI guide](docs/cli.md) covers `defineResource`, JSON and YAML configuration, environments, completion, output formats and batch writes.

## Start a service CLI

Use `--cli-only` for a standalone command line that calls your service directly. Choose `http` for REST endpoints, `openapi` for a JSON or YAML API document, or `sdk` for a function or client library. From a checkout, generate a project in a new directory.

```sh
bun run create my-cli --template http --cli-only
cd my-cli
bun install
bun run mock
```

Keep the local API running. In a second terminal inside `my-cli`, run the following commands.

```sh
bun cli.mjs users get 42 --json
bun cli.mjs users get --help
```

The first command sends `GET /users/42` directly to the API. To use your own service, set `API_BASE` and edit the operations in `cli.mjs`. The `openapi` template runs the same calls. Replace its `openapi.json` and edit the selected operation IDs in `cli.mjs`. The offline `sdk` template needs only `bun install` and `bun cli.mjs text hex Hello --json`.

The `--cli-only` starter installs the SDK and its ordinary dependencies. It leaves out the MCP SDK and the JSONC and TOML parsers. The generated CLI imports `@myriosx/toolkit/cli` and talks directly to the API. Omit `--cli-only` to have the generator install the MCP peers and wire up `bun cli.mjs mcp`. The repository itself includes MCP dependencies for development and integration tests.

Projects generated from the checkout use a local file dependency on `toolkit`. The npm package also includes the `create-ai-kit` executable for projects using a published package. [See the binding and policy options](docs/operations.md#bind-rest-endpoints).

## Install or update a CLI

If your team gave you a release, choose the archive for your operating system and CPU. Unpack it in a temporary folder. For example, the offline demo on an Apple Silicon Mac runs with the following commands.

```bash
shasum -a 256 -c demo-cli-0.1.0-darwin-arm64.tar.gz.sha256
tar -xzf demo-cli-0.1.0-darwin-arm64.tar.gz
./demo-cli --install
```

The installer defaults to `~/.local/bin`. If you see a PATH hint, run the printed command in your terminal. You can also use the full path directly. The standalone program runs without Bun or Node.js.

```bash
~/.local/bin/demo-cli hello greet Alice
~/.local/bin/demo-cli mcp config
```

To update, unpack the new archive separately and run its `--install` command again. Use the same `--dir <path>` if you chose a custom directory. The installer uses the file you selected, including older versions. It preserves the login store, skips identical builds and refuses to replace an unrelated or modified executable. It never edits your shell profile.

Run `mcp config` **from the installed copy** to print an importable `mcpServers` object with an absolute path. Merge that entry into your MCP client settings or use `mcp install --client codex` to manage the Codex entry directly. The output contains no account credentials. For a gateway CLI, log in using the same OS account as the client. If your gateway depends on environment settings, provide them in the client as well.

## Try it locally

From the repository root, run the complete demo with a temporary local gateway. It handles sign-in, reads, write previews, confirmation, MCP, and cleanup automatically.

```bash
bun install
bun run demo
```

To explore the local gateway interactively, start `bun run server` in one terminal. In another terminal at the repository root, run the following commands.

```bash
bun run cli auth login
bun run cli tools
bun run cli orders list --status paid --all
bun run cli mcp config
```

For a single command without a server or account, try the [static example](examples/static-cli/src/index.ts).

```bash
bun examples/static-cli/src/index.ts hello greet Alice --excited false
bun examples/static-cli/src/index.ts notes create --help
bun examples/static-cli/src/index.ts notes create --title Weekend --body "Visit the park" --dry-run
```

## Connect a service

Try the [user CRUD example](examples/users-cli/README.md) to call REST endpoints directly from the CLI. Start `bun run users:mock` in one terminal and run `bun run users get 42 --json` in another. The example covers cursor pagination, partial updates, write previews and confirmation.

Use `defineHttpService` for REST endpoints, `fromOpenAPI` for selected operations from an API document, `defineTool` for typed functions, `defineService` for existing JSON Schema operations, or `defineTask` for background jobs. Combine the returned tools in a single app. For changing catalogs, supply a custom catalog and invoker. [See the integration guide](docs/operations.md).

The [service integration example](examples/services-cli/README.md) calls a local library and uses fixtures for CMS publication, an image request, a video task and a SaaS export. Each integration owns its response format. The shared SDK supplies [explicit results, polling, cancellation, write receipts and audit hooks](docs/operations.md).

```bash
bun run services articles publish approved --dry-run
bun run services images generate "a blue kite" --yes --idempotency-key image-1
bun run services videos start "a blue kite" --yes
bun run services videos wait <id>
```

Replace `<id>` with the ID from the start command. Submitting a job and waiting for its output are separate operations.

## Try a deployment CLI

The [operations example](examples/ops-cli/README.md) simulates staging and production locally. Preview a release, apply it, then inspect the rollback target. To exercise automatic recovery, follow the example's failed health check.

```bash
bun run ops release list
bun run ops deploy v1.2.0 --env staging --dry-run
bun run ops deploy v1.2.0 --env staging --yes
bun run ops status
bun run ops rollback --env staging --dry-run
bun run ops rollback --env staging --yes
```

## Build a CLI

In a Bun workspace that depends on `@myriosx/toolkit` and `zod`, define a local tool and pass it directly to `createCli`.

```ts
import { createCli, defineTool } from "@myriosx/toolkit";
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
import { createGatewayCli } from "@myriosx/toolkit";

await createGatewayCli({
  name: "company",
  gateway: "https://api.example.com",
  oauth: { clientId: "your-registered-client" },
}).run();
```

Replace the URL and client ID with your provider's settings. The gateway defaults to acting as both issuer and resource. Set `oauth.issuer` for a separate identity provider. If your provider supports dynamic registration, you can omit the client ID and run `company auth register` before `company auth login`. Local state lives under `~/.ai-kit/cli-<name>` unless you pass `stateDir` or a transactional `store`. Add `tools` for hybrid mode.

Both shortcuts expose `app.runtime` and use version `0.0.0` when omitted. Programmatic CLIs are CLI-only by default. To enable stdio, [install the MCP peers](docs/mcp.md#enable-mcp-in-a-cli), import `stdioMcp` from `@myriosx/toolkit/mcp/cli` and set `mcp: stdioMcp()`. The separate `@myriosx/toolkit/mcp` entry provides the client and server APIs.

## Common tasks

| Goal                                                      | Command                                            |
| --------------------------------------------------------- | -------------------------------------------------- |
| Find commands and inspect their parameters in one request | `company tools orders --verbose --json`            |
| Check valid choices, defaults and examples                | `company orders list --help`                       |
| Collect up to 5 pages with the same filters               | `company orders list --status paid --all=5 --json` |
| Print local MCP client settings                           | `company mcp config`                               |
| Start local MCP using the CLI session                     | `company mcp`                                      |

Use a positional argument or its named flag once. Repeat array flags in order. For a named value that starts with `--` or equals `-h` or `-y`, use the inline form, such as `--title=-h`. Booleans accept `--excited`, `--excited false`, `--excited=false` and `--no-excited` when available. Use `--` before a literal positional value such as `false` after a boolean flag. A separated `--dry-run false` is rejected to prevent accidental execution. Review previews before explicitly confirming writes.

For read tools that declare a string `nextToken` and return paginated arrays, `--all` follows up to 50 pages. Use `--all=N` for a limit from 1 to 100. If `meta.pagination.complete` is false, continue with the same filters and `--next-token`. A tool's own `--all` field takes precedence. See the [interactive demo](examples/full-e2e-demo/README.md) for a working gateway.

## Deploy a remote MCP service

Follow the [production guide](docs/production.md) to check configuration offline, set per-process limits, collect metrics and test recovery. Run `bun run verify:production` for the local concurrent upload test or `bun run bench:uploads` for a [throughput and memory comparison](docs/production.md#measure-upload-capacity) at 32, 128 and 512 callers, including a run with 512 different files. See [Ajv input validation](docs/operations.md#input-validation) for the supported schema contract.

## Workspace Packages

| Package                                                          | Role                                                                                                                                                                   |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`toolkit/src/core`](toolkit/src/core) (`@myriosx/toolkit/core`) | Stateless tool runtime, Ajv 2020-12 validation and Zod transforms, WritePolicy, HTTP client, OAuth 2.1 (RFC 8414/8628/7591/8707/9728/7009), and ETag dynamic catalog   |
| [`toolkit/src/cli`](toolkit/src/cli) (`@myriosx/toolkit/cli`)    | Thin agent-native CLI adapter (`auth`, `tools`, `describe`, `mcp`, arbitrary-depth routing, JSON envelopes, deterministic exit codes)                                  |
| [`toolkit/src/mcp`](toolkit/src/mcp) (`@myriosx/toolkit/mcp`)    | Local `stdio` MCP and multi-tenant Remote Streamable HTTP MCP (`Bun.serve`), Adaptive Direct / Meta-Tool modes (`<= 25` direct + `list_changed`, `> 25` 3 meta-tools)  |
| [`examples/`](examples)                                          | [Service integrations](examples/services-cli/README.md), `full-e2e-demo`, `static-cli`, `gateway-cli`, `remote-mcp-server` and [`ops-cli`](examples/ops-cli/README.md) |
| [`skills/`](skills)                                              | Two standalone Markdown guides: `ai-kit-cli` (agent usage) and `ai-kit-builder` (SDK authoring)                                                                        |

## Development

Use Bun Canary for the workspace checks, including the built-in `bun lint` command. Node.js 26 and npm are also needed to verify the packed SDK.

```bash
bun install
bun check        # TypeScript typecheck
bun lint         # Lint
bun fmt --check  # Format check
bun test         # Unit & integration tests
bun run verify   # Run the workspace checks
```

[CI](.github/workflows/ci.yml) runs on every push and pull request and supports manual runs. It installs the frozen lockfile, runs `bun run verify` and checks the packed SDK with `bun run verify:npm`. The workflow has read-only repository permissions and does not publish packages.

When upgrading a gateway, [declare an explicit policy](docs/gateway-contract.md#tool-policies) for each tool before updating clients. Writes now require an explicit opt-in for [automatic 401 retries](docs/operations.md#retrying-after-a-401).

## Release the SDK to npm

Use Bun, Node.js and npm from the repository root. [toolkit/package.json](toolkit/package.json) defines the SDK version, dependencies and public entries. The source workspace is private. The release script compiles it to one public ESM package with TypeScript declarations, a README and the [MIT license](LICENSE).

```bash
bun run pack:npm     # Build a single .tgz under dist/npm
bun run verify:npm   # Install it in a temporary project and run a typed consumer
bun run release:npm  # Run workspace checks and rehearse publication
```

The rehearsal uses `npm publish --dry-run --offline`. Installing dependencies may require network access. The consumer imports all public entries on Node and Bun. Project login and browser callbacks run on Bun and Node with built-in SQLite. Use Bun for the system keychain and standalone builds.

Before uploading, sign in with `npm login` and verify that `npm whoami` identifies a publisher for `@myriosx`. Run `bun run release:npm --publish` to publish `@myriosx/toolkit`. A retry skips a version with identical contents. If the published archive differs, increment the version before retrying.

## Package a CLI

Run the packaging script on each target OS and CPU with Bun and `tar` installed. It compiles the given entry, runs the resulting CLI with `--version`, and creates a `.tar.gz` and a companion `.sha256` under `dist/`. Pass `--outdir <path>` to change the destination.

```bash
# Offline demo
bun run package:cli

# Interactive demo CLI, backed by bun run server
bun run package:cli examples/full-e2e-demo/src/cli.ts

# Your own createCli or createGatewayCli entry
bun run package:cli src/index.ts
```

Use an application name made of ASCII letters, numbers, dots, underscores and hyphens, starting with a letter or number. Set `version` in your entry. The resulting executable ignores working-directory `.env` and `bunfig.toml` files. The script creates local artifacts only. Signing, notarization and publishing are separate release steps.

See [docs/architecture.md](docs/architecture.md) and [docs/gateway-contract.md](docs/gateway-contract.md) for architecture boundaries and gateway protocol details.
