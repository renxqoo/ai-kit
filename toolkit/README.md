# @myriosx/toolkit

Define a tool once and use it from TypeScript, a command line or an MCP client. The runtime handles input validation, tool discovery and write policies for all three.

```sh
npm install @myriosx/toolkit
```

## Use a local OpenAPI document

```sh
npx ai-kit init
npx ai-kit add ./openapi.yaml
npx ai-kit tools
npx ai-kit doctor
```

For protected APIs, configure a project `baseUrl` and [authentication settings](https://github.com/renxqoo/ai-kit/blob/main/docs/cli.md#project-login). Use `npx ai-kit auth login`, `auth status` and `auth logout`. The CLI and local stdio server share the selected account.

For optional MCP support, install `@modelcontextprotocol/sdk@^1.32.2` and run `npx ai-kit mcp test` to verify discovery or `npx ai-kit mcp` to serve the configured APIs over stdio. Add `jsonc-parser@^3.3.1` and `smol-toml@^1.9.1` to use `npx ai-kit mcp config --client codex`.

Supply `init --base-url <url>` when the document lacks a concrete server. `add` records supported operation IDs in `ai-kit.config.json`. Use `--include listUsers,getUser` to select a subset. For `GET /users/{id}` try `npx ai-kit users get 42 --json`. See the [CLI guide](https://github.com/renxqoo/ai-kit/blob/main/docs/cli.md) for resource configuration, batch input and export formats.

## Connect an API

After installation, run `npx create-ai-kit my-cli --template http --cli-only` to call REST endpoints directly. Use `openapi` to start from a local API document or `sdk` for an offline library example. The generator requires a new directory. Omit `--cli-only` to also enable the built-in stdio MCP server.

For an existing project, the following example imports one operation from a local OpenAPI 3.0 or 3.1 document. Set `API_BASE` to your service URL and replace `getUser` with an operation ID from the document.

```js
import { createCli, fromOpenAPI } from "@myriosx/toolkit/cli";

const tools = fromOpenAPI({
  name: "users",
  spec: new URL("./openapi.json", import.meta.url),
  baseUrl: process.env.API_BASE,
  include: ["getUser"],
  overrides: { getUser: { name: "get" } },
});
await createCli({ name: "company", tools }).run();
```

Local JSON and YAML schemas can reference one another. For a multipart file field, run `company users upload --file @./report.pdf --yes` after adding the `upload` operation to the example above. Local CLI flags and the SDK helper `uploadFile("./report.pdf")` stream files. JSON and MCP callers pass `{"file":{"filename":"note.txt","base64":"SGVsbG8="}}`. See [OpenAPI parameters and uploads](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md#import-selected-openapi-operations) for mixed bodies, XML encoding and media selection.

SDK, CLI, OpenAPI and MCP inputs share Ajv draft 2020-12 validation. Unsupported rules fail registration. See the [production guide](https://github.com/renxqoo/ai-kit/blob/main/docs/production.md) for resource limits, runtime metrics and rollout checks.

Use `defineHttpService` to declare REST operations directly with Zod or JSON Schema. GET is read-only. Other supported methods default to required confirmation and local preview. See [HTTP and OpenAPI bindings](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md#bind-rest-endpoints).

## Run a tool

Save this example as `demo.mjs`. Run `node demo.mjs ping --json` or `bun demo.mjs ping --json`.

```js
import { createCli, defineTool } from "@myriosx/toolkit";

const ping = defineTool({
  name: "ping",
  description: "Check that the service is ready",
  run: () => ({ data: { alive: true } }),
});

await createCli({ name: "demo", tools: [ping] }).run();
```

Run `bun demo.mjs tools --verbose` to inspect the tool. The root and `/cli` entries support command-line use with no MCP dependencies. The `--cli-only` generator flag also leaves these dependencies out of the new project.

On paginated reads, `--all` collects up to 50 pages by default. The combined JSON data array can contain up to 16 MiB in UTF-8. For larger results, use `--json` and pass each page's `meta.pagination.nextToken` to `--next-token`.

## Share a runtime

For the HTTP MCP adapter, install `@modelcontextprotocol/sdk@^1.32.2` alongside the toolkit. Create a runtime and pass it to the adapters you need. This example uses the same `ping` definition as above.

```ts
import { createRuntime } from "@myriosx/toolkit";
import { createHttpMcpHandler } from "@myriosx/toolkit/mcp";

const runtime = createRuntime({ tools: [ping] });
const result = await runtime.invoke({ tool: "ping" });
const mcp = createHttpMcpHandler({ name: "demo", version: "1.0.0", runtime });
// Pass mcp.fetch to your HTTP server. Call await mcp.close() during shutdown.
```

Return JSON-compatible `data` (object, array or null) and optional object `meta`. Convert `BigInt` identifiers to strings. The runtime checks the final JSON result before reporting success. A `contract_violation` can occur after a write has taken effect.

After `mcp.close()`, new MCP requests receive HTTP 503. A dispatched stateless call may finish. If a stateful session closes before a write returns, check the outcome before retrying.

## MCP clients and servers

To add local stdio and configuration commands to the previous CLI, run `npm install @modelcontextprotocol/sdk@^1.32.2 jsonc-parser@^3.3.1 smol-toml@^1.9.1`. Import `stdioMcp` from `@myriosx/toolkit/mcp/cli` and pass `mcp: stdioMcp()` to `createCli` or `createGatewayCli`. A generated project without `--cli-only` already includes this setup.

Run `mcp test` on your CLI to check stdio discovery, then `mcp install --client cursor` to register it with Cursor. Use `createMcpClient` to call another server, `fromMCP` to import selected tools or `createMcpGateway` to connect multiple services. Use `serveMcp` to start a Bun HTTP listener. The [MCP guide](https://github.com/renxqoo/ai-kit/blob/main/docs/mcp.md) includes a runnable example, configuration paths, write policies and shutdown handling.

## MCP search

Use the exact names in `tools/list`. Direct calls use names such as `orders_list`. In meta mode, pass the canonical name `orders.list` to `invoke_tool`.

`search_tools` returns 25 matches by default. Set `limit` from 1 to 100. While `meta.pagination.complete` is false, pass `meta.pagination.nextToken` as `cursor` with the same `query` and `group`. See [search pagination](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md#page-through-mcp-tool-search).

## Write safety

An HTTP catalog needs a nonblank string `version`. Every HTTP catalog entry needs an explicit `policy.mode` of `"read"` or `"write"`. The SDK rejects malformed policies. Writes default to one execution attempt. Enable `retryOn401: true` only with `idempotency: "required"` and a provider that deduplicates all effects by key. See [retrying after a 401](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md#retrying-after-a-401).

## Entry points

The package ships all entry points. Only MCP consumers need the optional peer dependencies.

| Import                          | Use                                                     |
| ------------------------------- | ------------------------------------------------------- |
| `@myriosx/toolkit`              | Runtime, tool definitions and CLI                       |
| `@myriosx/toolkit/core`         | Define tools, bind existing services and invoke tasks   |
| `@myriosx/toolkit/cli`          | Build local or gateway-backed command lines             |
| `@myriosx/toolkit/mcp/cli`      | Opt into stdio and MCP configuration commands           |
| `@myriosx/toolkit/mcp`          | MCP client, gateway, stdio and Streamable HTTP servers  |
| `@myriosx/toolkit/core/runtime` | Invoke tools without importing local storage or the CLI |

The package ships ESM and TypeScript declarations. Install `zod@^4` directly if you import Zod to describe tool inputs. Saved sessions work with Bun or Node with built-in SQLite. Use Bun for the system keychain and standalone compilation.

See the [service guide](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md), [gateway contract](https://github.com/renxqoo/ai-kit/blob/main/docs/gateway-contract.md) and [remote MCP example](https://github.com/renxqoo/ai-kit/tree/main/examples/remote-mcp-server).
