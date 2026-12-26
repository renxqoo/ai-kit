# @myriosx/toolkit/core

Define typed tools and execute them through a shared local or gateway runtime.

```sh
bun add @myriosx/toolkit zod
```

```ts
import { createRuntime, defineTool } from "@myriosx/toolkit/core";
import { z } from "zod";

const greet = defineTool({
  name: "hello.greet",
  input: z.object({ name: z.string() }),
  run: (_, { name }) => ({ data: { greeting: `Hello, ${name}!` } }),
});
const runtime = createRuntime({ tools: [greet] });
const result = await runtime.invoke({ tool: "hello.greet", input: { name: "Ada" } });
console.log(result.ok ? result.data : result.error.message);
```

The OAuth manager supports browser callbacks on Bun and Node. The synchronous loopback listener and built-in keychain backend use Bun. Local locks use the built-in SQLite driver of the current runtime. The package ships ESM and TypeScript declarations. For stateless servers, import the `/core/runtime`, `/core/catalog`, `/core/store`, `/core/tool-contract` and `/core/auth-bearer` subpaths as needed.

For provider-specific business results, use `resolveOutcome`. For background work, spread `...defineTask({ name, input, start, status, cancel })` into the runtime's tool list. Omit `cancel` for providers without cancellation. A start result can be queued. Use the wait tool for the completed result.

See [results, tasks and repeated writes](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md) and the [gateway contract](https://github.com/renxqoo/ai-kit/blob/main/docs/gateway-contract.md).

To bind an existing SDK or RPC client, import `defineService` from `@myriosx/toolkit/core/tool-contract`. Declare the operations, their JSON object schemas and policies, then pass one `invoke(operation, input, ctx)` function. The [service guide](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md) shows how to share these tools across CLI and MCP.
