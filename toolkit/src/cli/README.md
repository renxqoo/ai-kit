# @myriosx/toolkit/cli

Build an agent-friendly command line with local tools, OAuth gateway discovery, and an optional stdio MCP server.

```sh
bun add @myriosx/toolkit
```

Save this example as `cli.ts`.

```ts
import { createCli, defineTool } from "@myriosx/toolkit/cli";

const ping = defineTool({
  name: "ping",
  description: "Check the local CLI",
  run: () => ({ data: { alive: true } }),
});
await createCli({ name: "demo", version: "1.0.0", tools: [ping] }).run();
```

```sh
bun cli.ts ping --json
bun cli.ts tools --verbose
bun cli.ts mcp config
bun compile cli.ts --outfile demo
```

This package is an SDK for building a CLI. The example creates the executable. For an OAuth gateway, use `createGatewayCli({ name, gateway, oauth: { clientId } })`. Use Bun for the full feature set, including OAuth browser login, file storage and native compilation.

Use `defineTask` for separate start, status, wait and optional cancel commands. The wait command prints progress on stderr in human mode. In automation, check the wait command's exit code and parse its `--json` result.

See the [service integrations](https://github.com/renxqoo/ai-kit/tree/main/examples/services-cli) and [full example](https://github.com/renxqoo/ai-kit/tree/main/examples/full-e2e-demo).

To bind an existing SDK or RPC client, import `defineService` from `@myriosx/toolkit/cli`. Declare the operations, their JSON object schemas and policies, then pass one `invoke(operation, input, ctx)` function. The [service guide](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md) shows how to share these tools across CLI and MCP.
