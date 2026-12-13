/// <reference types="node" preserve="true" />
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
  const stdinStream = options.stdin ?? process.stdin;
  const server = createMcpServer(options, "mcp-stdio");
  const transport = new StdioServerTransport(stdinStream, options.stdout);

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  let closing: Promise<void> | undefined;

  const detachListeners = () => {
    options.signal?.removeEventListener("abort", onShutdownSignal);
    stdinStream.off("end", onStdinEnded);
    stdinStream.off("close", onStdinEnded);
  };

  const shutdown = (): Promise<void> => {
    if (!closing) {
      detachListeners();
      closing = server
        .close()
        .catch(() => {})
        .finally(() => resolveClosed());
    }
    return closing;
  };

  const onShutdownSignal = () => {
    void shutdown();
  };
  const onStdinEnded = () => {
    void shutdown();
  };

  transport.onclose = () => {
    detachListeners();
    resolveClosed();
  };

  if (options.signal?.aborted) {
    resolveClosed();
  } else {
    await server.connect(transport);
    if (options.signal?.aborted || stdinStream.readableEnded || stdinStream.destroyed) {
      await shutdown();
    } else {
      options.signal?.addEventListener("abort", onShutdownSignal, { once: true });
      stdinStream.once("end", onStdinEnded);
      stdinStream.once("close", onStdinEnded);
    }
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
      await shutdown();
    },
  };
}
