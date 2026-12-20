# @myriosx/toolkit

Define a tool once and use it from TypeScript, a command line or an MCP client. The runtime handles input validation, tool discovery and write policies for all three.

```sh
npm install @myriosx/toolkit
```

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

Run `bun demo.mjs tools --verbose` to inspect the tool or `bun demo.mjs mcp config` to print the configuration for an MCP client. With a list of tools, `createCli` creates the runtime and enables local stdio MCP by default.

## Share a runtime

For programmatic use, create a runtime and pass it to the adapters you need. This example uses the same `ping` definition as above.

```ts
import { createRuntime, createHttpMcpHandler } from "@myriosx/toolkit";

const runtime = createRuntime({ tools: [ping] });
const result = await runtime.invoke({ tool: "ping" });
const mcp = createHttpMcpHandler({ name: "demo", version: "1.0.0", runtime });
// Pass mcp.fetch to your HTTP server. Call await mcp.close() during shutdown.
```

## Write safety

Every HTTP catalog entry needs an explicit `policy.mode` of `"read"` or `"write"`. The SDK rejects malformed policies. Writes default to one execution attempt. Enable `retryOn401: true` only with `idempotency: "required"` and a provider that deduplicates all effects by key. See [retrying after a 401](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md#retrying-after-a-401).

## Entry points

All exports ship together. Use the root for convenience or import a specific module.

| Import                          | Use                                                     |
| ------------------------------- | ------------------------------------------------------- |
| `@myriosx/toolkit`              | Runtime, tool definitions, CLI and MCP APIs             |
| `@myriosx/toolkit/core`         | Define tools, bind existing services and invoke tasks   |
| `@myriosx/toolkit/cli`          | Build local or gateway-backed command lines             |
| `@myriosx/toolkit/mcp`          | Serve local stdio or Streamable HTTP MCP                |
| `@myriosx/toolkit/core/runtime` | Invoke tools without importing local storage or the CLI |

The package ships ESM and TypeScript declarations. Install `zod@^4` directly if you import Zod to describe tool inputs. Use Bun for local SQLite locking, browser login and standalone compilation.

See the [service guide](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md), [gateway contract](https://github.com/renxqoo/ai-kit/blob/main/docs/gateway-contract.md) and [remote MCP example](https://github.com/renxqoo/ai-kit/tree/main/examples/remote-mcp-server).
