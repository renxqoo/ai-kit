# @myriosx/toolkit/mcp

Expose an ai-kit runtime over local stdio or Streamable HTTP. The default adaptive mode exposes direct tools for small catalogs and search, describe and invoke tools for larger ones.

```sh
bun add @myriosx/toolkit @modelcontextprotocol/sdk@^1.32.2
```

Save as `server.ts` and configure your MCP client to launch `bun server.ts`.

```ts
import { createRuntime, defineTool } from "@myriosx/toolkit/core";
import { startStdioMcp } from "@myriosx/toolkit/mcp";

const ping = defineTool({ name: "ping", run: () => ({ data: { alive: true } }) });
const runtime = createRuntime({ tools: [ping] });
const server = await startStdioMcp({ name: "demo", version: "1.0.0", runtime });
await server.closed;
```

Keep stdout available for MCP messages. For HTTP, use `createHttpMcpHandler` with a request-scoped identity and call `close()` during shutdown. See the [remote server example](https://github.com/renxqoo/ai-kit/tree/main/examples/remote-mcp-server).

Shutdown rejects new requests with HTTP 503 and releases stateful sessions. A call already dispatched in stateless mode can finish. If a pending stateful JSON request returns `retryable: false`, check the outcome before repeating a write.

## Connect a client

See the [MCP guide](https://github.com/renxqoo/ai-kit/blob/main/docs/mcp.md) for `createMcpClient`, `fromMCP`, `createMcpGateway`, `serveMcp`, resources, prompts and desktop client configuration.

## Calling tools

Read `tools/list` before invoking a write. Direct calls use the advertised `_dryRun`, `_confirm` and `_idempotencyKey` controls. If a control collides with a field or affects business validation, the schema gives the business object a wrapper such as `input`. For example, a write with `maxProperties: 1` can accept `{"input":{"id":"ord-1001"},"_confirm":true}` without counting the confirmation as a second business field. Use the wrapper name in the listing. On a flat write, `dryRun`, `confirmed` and `idempotencyKey` are accepted only when declared as business fields. They never act as direct controls.

In meta mode, `invoke_tool` accepts only `name`, `input`, `dryRun`, `confirmed` and `idempotencyKey`. Put business arguments inside `input`. For example, preview a refund with `{"name":"orders.refund","input":{"id":"ord-1001","reason":"duplicate"},"dryRun":true}`.

Use a JSON Schema 2020-12 validator for Zod tuple inputs. For example, import `Ajv2020` from `ajv/dist/2020.js` and call `new Ajv2020().compile(tool.inputSchema)`. The default Ajv provider in MCP SDK 1.32.2 can reject valid tuples by applying `items: false` to every position. In meta mode, the runtime validates the nested business input.

## Binding a service

To bind an existing SDK or RPC client, import `defineService` from `@myriosx/toolkit/core/tool-contract`. Declare the operations, their JSON object schemas and policies, then pass one `invoke(operation, input, ctx)` function. The [service guide](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md) shows how to share these tools across CLI and MCP.
