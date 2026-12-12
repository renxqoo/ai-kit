import type { Readable, Writable } from "node:stream";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./bridge.js";
import type { McpServerBridgeOptions } from "./types.js";

export interface StdioMcpOptions extends McpServerBridgeOptions {
  stdin?: Readable;
  stdout?: Writable;
  signal?: AbortSignal;
}

export interface StdioMcpHandle {
  readonly server: McpServer;
  readonly transport: StdioServerTransport;
  /** Resolves once the stdio transport closes (e.g. client disconnects or stdin ends). */
  readonly closed: Promise<void>;
  notifyToolsChanged(): Promise<void>;
  close(): Promise<void>;
}

/** Start a local stdio MCP server wired to the runtime (reuses local OAuth 2.1 session). */
export async function startStdioMcp(options: StdioMcpOptions): Promise<StdioMcpHandle> {
  const server = createMcpServer(options, "mcp-stdio");
  const transport = new StdioServerTransport(options.stdin, options.stdout);

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  transport.onclose = () => resolveClosed();
  await server.connect(transport);

  const onAbort = () => {
    void server.close().finally(() => resolveClosed());
  };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  return {
    server,
    transport,
    closed,
    async notifyToolsChanged() {
      const identity = options.auth
        ? await options.auth.resolve().catch(() => null)
        : options.runtime.defaultAuth
          ? await options.runtime.defaultAuth.resolve().catch(() => null)
          : null;
      await options.runtime.catalog.invalidate?.(identity);
      await server.server.sendToolListChanged();
    },
    async close() {
      options.signal?.removeEventListener("abort", onAbort);
      await server.close();
      resolveClosed();
    },
  };
}
