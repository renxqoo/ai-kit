import { createRuntime, type ToolRuntime } from "../core/runtime/index.js";
import type { AnyLocalTool } from "../core/tool/types.js";
import { duration } from "../core/tool/deadline.js";
import { ValidationError } from "../core/errors/index.js";
import { createHttpMcpHandler } from "./http.js";
import type { HttpMcpController, HttpMcpHandlerOptions } from "./types.js";

export type ServeMcpOptions = Omit<HttpMcpHandlerOptions, "runtime" | "version"> & {
  version?: string;
  hostname?: string;
  port?: number;
  signal?: AbortSignal;
  shutdownTimeoutMs?: number;
} & ({ tools: readonly AnyLocalTool[]; runtime?: never } | { runtime: ToolRuntime; tools?: never });
export interface RunningMcpServer extends HttpMcpController {
  readonly url: URL;
  readonly port: number;
  readonly runtime: ToolRuntime;
}

/** Bun listener. The request handler remains usable with other web-standard hosts. */
export async function serveMcp(options: ServeMcpOptions): Promise<RunningMcpServer> {
  if (typeof Bun === "undefined")
    throw new ValidationError({
      subtype: "unsupported_runtime",
      message: "serveMcp requires Bun. Use createHttpMcpHandler for other hosts.",
    });
  const {
    signal,
    hostname = "127.0.0.1",
    port = 3000,
    version = "0.0.0",
    shutdownTimeoutMs = 10000,
  } = options;
  signal?.throwIfAborted();
  duration(shutdownTimeoutMs, "shutdownTimeoutMs");
  if (
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535 ||
    Boolean(options.runtime) === Boolean(options.tools)
  )
    throw new ValidationError({
      subtype: "invalid_argument",
      message: "Supply a port from 0 to 65535 and either tools or runtime",
    });
  const runtime = options.runtime ?? createRuntime({ tools: options.tools });
  const handler = createHttpMcpHandler({ ...options, runtime, version });
  try {
    const server = Bun.serve({
      hostname,
      port,
      maxRequestBodySize: options.maxRequestBytes ?? 4 * 1024 * 1024,
      fetch: handler.fetch,
    });
    const url = new URL(server.url);
    url.pathname = options.mcpPath ?? "/mcp";
    let closing: Promise<void> | undefined;
    const stop = () => {
      void close();
    };
    function close() {
      return (closing ??= (async () => {
        signal?.removeEventListener("abort", stop);
        const deadline = setTimeout(() => void server.stop(true), shutdownTimeoutMs);
        try {
          const draining = server.stop(false);
          handler.closeSubscriptions();
          await draining;
        } finally {
          clearTimeout(deadline);
          await handler.close();
        }
      })());
    }
    signal?.addEventListener("abort", stop, { once: true });
    return { ...handler, runtime, port: server.port!, url, close };
  } catch (error) {
    await handler.close();
    throw error;
  }
}
