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
bun compile cli.ts --outfile demo
```

The CLI runs without any MCP dependencies. To add stdio later, follow the [MCP setup guide](https://github.com/renxqoo/ai-kit/blob/main/docs/mcp.md#enable-mcp-in-a-cli). The example creates the executable. For an OAuth gateway, use `createGatewayCli({ name, gateway, oauth: { clientId } })`. The OAuth manager supports browser login on Bun and Node. File stores require built-in SQLite. Use Bun for the system keychain and native compilation.

Use `defineTask` for separate start, status, wait and optional cancel commands. The wait command prints progress on stderr in human mode. In automation, check the wait command's exit code and parse its `--json` result.

Cancelling a pipe read returns exit code 4. On paginated reads, `--all` stops with exit code 2 and empty stdout when the combined JSON array exceeds 16 MiB. See [input and result limits](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md#cli-input-and-result-limits).

See the [service integrations](https://github.com/renxqoo/ai-kit/tree/main/examples/services-cli) and [full example](https://github.com/renxqoo/ai-kit/tree/main/examples/full-e2e-demo).

To bind an existing SDK or RPC client, import `defineService` from `@myriosx/toolkit/cli`. Declare the operations, their JSON object schemas and policies, then pass one `invoke(operation, input, ctx)` function. The [service guide](https://github.com/renxqoo/ai-kit/blob/main/docs/operations.md) shows how to share these tools across CLI and MCP.
