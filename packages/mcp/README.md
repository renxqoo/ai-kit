# @ai-kit/mcp

Expose an ai-kit runtime over local stdio or Streamable HTTP. The default adaptive mode exposes direct tools for small catalogs and search, describe and invoke tools for larger ones.

```sh
bun add @ai-kit/core @ai-kit/mcp
```

Save as `server.ts` and configure your MCP client to launch `bun server.ts`.

```ts
import { createRuntime, defineTool } from "@ai-kit/core";
import { startStdioMcp } from "@ai-kit/mcp";

const ping = defineTool({ name: "ping", run: () => ({ data: { alive: true } }) });
const runtime = createRuntime({ tools: [ping] });
const server = await startStdioMcp({ name: "demo", version: "1.0.0", runtime });
await server.closed;
```

Keep stdout available for MCP messages. For HTTP, use `createHttpMcpHandler` with a request-scoped identity and call `close()` during shutdown. See the [remote server example](https://github.com/renxqoo/ai-kit/tree/main/examples/remote-mcp-server).

To bind an existing SDK or RPC client, import `defineService` from `@ai-kit/core/tool-contract`. Declare the operations, their JSON object schemas and policies, then pass one `invoke(operation, input, ctx)` function. The [service guide](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md) shows how to share these tools across CLI and MCP.
