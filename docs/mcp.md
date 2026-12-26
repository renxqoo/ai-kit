# Connect, import and serve MCP tools

Use `createMcpClient` to call an MCP endpoint directly. Use `fromMCP` to register selected tools in a CLI, or `createMcpGateway` for a live catalog. All three use the same client and accept stdio or Streamable HTTP.

## Start an existing ai-kit project

With the optional protocol SDK installed, run `npx ai-kit mcp test` after `npx ai-kit init` and `npx ai-kit add ./openapi.yaml`. Run `npx ai-kit mcp` for stdio or generate a desktop launch entry with `npx ai-kit mcp config --client codex`. The [project guide](cli.md#run-the-project-as-an-mcp-server) covers optional dependencies, environment selection and catalog settings.

## Enable MCP in a CLI

The root and `@myriosx/toolkit/cli` work with zero MCP dependencies. From the checkout, `bun run create my-cli --cli-only` generates that setup. Omit `--cli-only` to generate a CLI with stdio and desktop configuration commands. For an existing project, install the optional peers and pass the adapter to the CLI.

```sh
npm install @myriosx/toolkit @modelcontextprotocol/sdk@^1.32.2 jsonc-parser@^3.3.1 smol-toml@^1.9.1
```

```ts
import { createCli, defineTool } from "@myriosx/toolkit/cli";
import { stdioMcp } from "@myriosx/toolkit/mcp/cli";

const ping = defineTool({ name: "ping", run: () => ({ data: { alive: true } }) });
await createCli({ name: "demo", tools: [ping], mcp: stdioMcp() }).run();
```

The same adapter works with `createGatewayCli` and an existing runtime. When upgrading, move MCP function and type imports from the package root to `@myriosx/toolkit/mcp`. Replace `mcp: true` with `mcp: stdioMcp()` and pass any previous option object to `stdioMcp(options)`. A CLI with no adapter, or with `mcp: false`, disables stdio. A custom `startStdioMcp` hook can provide a server on its own.

## Run both ends locally

For clients and servers without CLI management commands, run `npm install @myriosx/toolkit @modelcontextprotocol/sdk@^1.32.2`. Save this as `ping.ts` and run `bun ping.ts`. The server listens on an available loopback port and shuts down after the call.

```ts
import { defineTool } from "@myriosx/toolkit";
import { createMcpClient, serveMcp } from "@myriosx/toolkit/mcp";

const ping = defineTool({ name: "ping", run: () => ({ data: { alive: true } }) });
const server = await serveMcp({
  name: "demo",
  port: 0,
  tools: [ping],
  resources: [{ name: "guide", uri: "docs://guide", read: () => "Call ping to check readiness." }],
  prompts: [
    {
      name: "greet",
      arguments: [{ name: "who", required: true }],
      get: ({ who }) => "Hello " + who,
    },
  ],
});
try {
  const client = await createMcpClient({ url: server.url });
  try {
    console.log((await client.listTools()).map((tool) => tool.name));
    const result = await client.callTool("ping");
    if (result.isError) throw new Error("ping failed");
    console.log(result.structuredContent);
    console.log((await client.readResource("docs://guide")).contents);
    console.log((await client.getPrompt("greet", { who: "Ada" })).messages);
  } finally {
    await client.close();
  }
} finally {
  await server.close();
}
```

`serveMcp` uses Bun. It accepts either `tools` or an existing `runtime` and defaults to `127.0.0.1:3000/mcp` with health at `/healthz`. Use `signal` to initiate shutdown and `await server.close()` to wait for it. The listener drains for up to `shutdownTimeoutMs` (10 seconds by default) before closing open connections. During this grace period the listener closes notification streams, rejects late subscriptions and lets active POSTs finish. On a separately mounted handler, `closeSubscriptions()` permanently stops stateful GET subscriptions. For another HTTP host, mount `createHttpMcpHandler(...).fetch` and close the handler during shutdown. See the [remote example](../examples/remote-mcp-server) and [production settings](production.md) for bearer verification, host and origin filters, request limits and metrics.

The same `resources` and `prompts` options work with `startStdioMcp` and `createCli({ name, tools, mcp: stdioMcp({ resources, prompts }) })`. Use `visible: ({ auth }) => auth?.subject === "alice"` to restrict both discovery and access. Handlers receive `{ auth, signal }` as the argument to `read` or the second argument to `get`. Return a string for text, or a full protocol result for richer content. Clients discover entries with `listResources()` and `listPrompts()`.

## Connect to another server

```ts
import { createMcpClient } from "@myriosx/toolkit/mcp";

const client = await createMcpClient({
  command: "bun",
  args: ["/absolute/path/to/cli.ts", "mcp"],
  timeoutMs: 10_000,
  onTrace: ({ traceId, method, durationMs, ok }) =>
    console.error({ traceId, method, durationMs, ok }),
});
try {
  console.log(await client.listTools());
} finally {
  await client.close();
}
```

Use a trusted executable and pass arguments separately. Set `cwd` and `env` explicitly for dependencies the child needs. Keep stdout reserved for protocol messages on a stdio server. For HTTP, supply `url` and optionally `bearerToken` or an MCP SDK `OAuthClientProvider` as `authProvider`. For interactive authorization, the host owns the redirect, callback validation and provider state. Reconnect with the same provider and `authorizationCode` to finish a pending authorization.

- `listTools()` follows cursors, shares concurrent discovery and caches results for 30 seconds. Set `cacheTtlMs: 0` to disable caching. Use `listTools({ refresh: true })` for an immediate refresh or `listToolsPage(cursor)` to handle individual pages. Automatic listing and a manual chain starting at page one are limited to `maxPages` (100) and `maxItems` (10,000). Follow one chain at a time. Repeated cursors and duplicate tool names within a chain fail. Each manual page updates checks for its tools. Checks for other tools remain available until the last page completes the replacement. An unrelated cursor ends that chain and updates the known tools within the item limit. A reconnect restarts automatic discovery at page one. Responses that arrive after cache invalidation or a newer full listing can still reach the original caller, but cannot replace current validation metadata.
- List tools before calling them to enable validation of advertised output schemas across pages and pool connections. `callTool(name, args, { signal, timeoutMs, traceId, onProgress })` returns an MCP result. Check `isError` before reading `structuredContent` or `content`. Transport and protocol failures throw. Traces include method, ID, duration, success and optional error subtype. Keep trace IDs free of sensitive data.
- `timeoutMs` defaults to 30 seconds. Each request has its own deadline. A disconnected slot reconnects on demand. Discovery can retry once after losing a connection. A lost tool response leaves the outcome unknown. Check the business result before retrying a write.
- `poolSize` defaults to 1 and accepts 1–64. Extra slots open on demand and can create independent processes or sessions. Keep one slot for session-bound operations. `maxConcurrentRequests` defaults to 512 on the client and 256 on the HTTP server. The runtime separately limits `maxConcurrentInvocations` to 512 by default. Size these limits together for your upstream capacity. Each HTTP client shares a keep-alive pool for MCP POSTs across its sessions. It keeps up to 512 idle sockets within the concurrency limit. Supply a custom `fetch` to control proxy settings or connection management yourself.

## Import selected tools into a CLI

```ts
import { createCli } from "@myriosx/toolkit/cli";
import { fromMCP } from "@myriosx/toolkit/mcp";

const tools = await fromMCP({
  name: "repo",
  url: "https://example.com/mcp",
  include: ["list_issues", "create_issue"],
  readOnly: ["list_issues"],
  aliases: { create_issue: "create" },
});
try {
  await createCli({ name: "company", tools }).run();
} finally {
  await tools.close();
}
```

Replace the URL and names with those from the upstream `tools/list`. This snapshot registers `repo.list-issues` and `repo.create`. All selected names must exist at startup. Pass an array of sources for multiple servers. Namespaces must be unique. Resolve normalization collisions with `aliases`. Pass `client` instead of connection options to reuse a client you own. Closing the import releases only connections it opened.

Imported calls expose the entire upstream `structuredContent` as runtime `data`, including any upstream envelope. Text or other content without structured data becomes `{ content }`. An upstream `isError` becomes `mcp_tool_error`. The import exposes tools only. Access resources and prompts through the client.

**Review access before importing.** The allowlist uses original upstream names. `include: "*"` selects everything visible, including future additions on refresh. Upstream hints never grant read-only status. Every operation outside `readOnly` requires local confirmation. A preview stays local. For trusted ai-kit peers, `forwardControls: ["create_issue"]` forwards confirmation and a caller-supplied idempotency key on confirmed writes when the direct schema declares those fields. For an ai-kit upstream with a large catalog, use `mode: "direct"` to import individual operations. Adaptive mode can expose the three meta tools instead.

## Aggregate a changing catalog

```ts
import { createRuntime } from "@myriosx/toolkit";
import { createMcpGateway, serveMcp } from "@myriosx/toolkit/mcp";

const gateway = await createMcpGateway([
  { name: "east", url: "https://east.example.com/mcp", include: ["ping"], readOnly: ["ping"] },
  { name: "west", url: "https://west.example.com/mcp", include: ["ping"], readOnly: ["ping"] },
]);
try {
  const proxy = await serveMcp({ name: "proxy", runtime: createRuntime(gateway), stateful: true });
  const unsubscribe = gateway.onToolsChanged(() => proxy.notifyToolsChanged());
  try {
    await new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
  } finally {
    unsubscribe();
    await proxy.close();
  }
} finally {
  await gateway.close();
}
```

Replace both example endpoints. This loopback example exposes `east_ping` and `west_ping`. For a mix of local and upstream tools, use `createRuntime({ tools, catalog: gateway.catalog, invoker: gateway.invoker })`. For per-user access, configure incoming authentication and set `allow: (auth, name) => auth?.subject === "alice" && name === "ping"` on a gateway source. The gateway checks access at discovery and invocation, and rejects stale descriptors after a catalog change. Each source uses its configured upstream identity. Incoming caller credentials stay local.

Upstream list-change notifications invalidate the client cache. The example forwards changes to connected downstream sessions. Stateful HTTP supports push over SSE. If the first subscription is still opening, the server coalesces pending changes into one notification for that session. The count returned by `notifyToolsChanged` includes sessions with a queued change. Delivery after a disconnect is best effort. For servers without push, refresh explicitly or let the cache expire on the next lookup. `await gateway.catalog.invalidate?.()` clears the catalog and upstream caches.

## Configure a desktop client

From the repository root, try `bun run services mcp test`. For a persistent installation, run the following commands from the installed copy of your CLI, substituting its name for `company`.

```sh
company mcp config --client codex
company mcp install --client codex
company mcp status --client codex --json
company mcp doctor --client codex
company mcp test --client codex
company mcp uninstall --client codex
```

`config` prints a snippet. `install` and `uninstall` edit the selected file. Omit `--client` for these two only when exactly one known configuration file exists. To use a separate file, pass `--client` and `--path /path/to/file` to each file-based command. Repeating the same install is safe. Conflicting entries require manual review. Codex removal requires the managed TOML block to remain intact.

| Target                                                                                 | Default used by the CLI                                                         | Format        |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------- |
| [Claude Desktop](https://modelcontextprotocol.io/docs/2026-07-28/develop/build-server) | `Claude/claude_desktop_config.json` under the OS application settings directory | `mcpServers`  |
| [Cursor](https://cursor.com/guides/coding-agent-mcp)                                   | `~/.cursor/mcp.json`                                                            | `mcpServers`  |
| [Codex](https://developers.openai.com/codex/mcp/)                                      | `$CODEX_HOME/config.toml` or `~/.codex/config.toml`                             | `mcp_servers` |
| [VS Code](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)       | `.vscode/mcp.json` in the working directory                                     | `servers`     |

Use `claude-desktop`, `cursor`, `codex` or `vscode` as the target. `status` checks all four by default. `doctor` reports whether launch paths exist and whether a selected entry matches. `test` starts this CLI as a child and performs MCP initialization and tool discovery. It skips business calls and never launches arbitrary commands read from a configuration file. Reload your desktop client after installation and provide any environment settings required by the service.

## Measure MCP load from the workspace

```sh
bun run bench:mcp
MCP_BENCH_STATEFUL=1 MCP_BENCH_POOL=4 bun run bench:mcp
MCP_BENCH_CONCURRENCY=512 MCP_BENCH_DELAY_MS=80 bun run bench:mcp
```

Each concurrency level (32, 128, 256, 512 by default) runs in a fresh process. The benchmark sets the client, HTTP and runtime limits to that level. It warms every worker twice and checks each of `MCP_BENCH_CALLS` measured responses (4,096 by default). `concurrency` counts callers. `peak` counts simultaneously executing handlers. A short handler (1 ms by default) may finish before every caller enters. Each JSON row includes throughput, p50/p95/p99 latency, CPU time per call, sampled peak RSS and growth since warm-up. Set `MCP_BENCH_MAX_RSS_MIB` and `MCP_BENCH_MAX_GROWTH_MIB` to change the 768 and 256 MiB budgets. The figures include both ends of the loopback connection in one Bun process. Repeat with your own workload before selecting production limits.
