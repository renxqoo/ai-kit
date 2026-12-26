import { waitWithSignal } from "../core/store/concurrency.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer } from "./bridge.js";
import type { HttpMcpHandlerOptions } from "./types.js";
import type { SerializedError } from "../core/errors/index.js";

export function jsonErrorResponse(
  status: number,
  error: SerializedError,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

export function shuttingDown() {
  return jsonErrorResponse(503, {
    type: "network",
    subtype: "server_shutting_down",
    code: 503,
    message: "MCP server is shutting down",
    retryable: true,
  });
}

export function transportOptions(options: HttpMcpHandlerOptions) {
  const enable = Boolean(options.allowedOrigins?.length || options.allowedHosts?.length);
  return {
    maxRequestBodySize: options.maxRequestBytes,
    enableJsonResponse: options.enableJsonResponse ?? !options.stateful,
    ...(enable ? { enableDnsRebindingProtection: true } : {}),
    ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
  };
}

export type OnFinish = (cleanup: () => void | Promise<void>) => void;

export async function handleStateless(
  options: HttpMcpHandlerOptions,
  shutdown: AbortSignal,
  request: Request,
  onFinish: OnFinish,
  authInfo?: AuthInfo,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonErrorResponse(
      405,
      {
        type: "api",
        subtype: "method_not_allowed",
        code: 405,
        message: "Only POST is supported on stateless MCP endpoint",
      },
      { allow: "POST" },
    );
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    ...transportOptions(options),
  });
  const server = createMcpServer(options, "mcp-http");
  try {
    await server.connect(transport);
  } catch (error) {
    await server.close().catch(() => {});
    throw error;
  }
  if (shutdown.aborted) {
    await server.close().catch(() => {});
    return shuttingDown();
  }

  onFinish(() => server.close().catch(() => {}));
  return postResponse(transport, request, authInfo);
}

export async function postResponse(
  transport: WebStandardStreamableHTTPServerTransport,
  request: Request,
  authInfo?: AuthInfo,
) {
  try {
    if (!request.signal.aborted)
      return await waitWithSignal(
        transport.handleRequest(request, { authInfo }),
        request.signal,
        "MCP client disconnected",
      );
  } catch (error) {
    if (!request.signal.aborted) throw error;
  }
  return jsonErrorResponse(499, {
    type: "network",
    code: 499,
    subtype: "cancelled",
    message: "MCP client disconnected",
    retryable: false,
  });
}

// JSON settles with the response, but POST SSE returns its headers before
// execution completes. Keep the server/session active until EOF or cancellation.
export async function servePost(
  signal: AbortSignal,
  handle: (onFinish: OnFinish, clientSignal: AbortSignal) => Promise<Response>,
  release: () => void,
): Promise<Response> {
  const stream = new AbortController();
  let cleanup: (() => void | Promise<void>) | undefined;
  let streaming = false,
    finished = false;
  async function finish() {
    if (finished) return;
    finished = true;
    try {
      await cleanup?.();
    } finally {
      release();
    }
  }
  try {
    const response = await handle(
      (fn) => {
        cleanup = fn;
      },
      AbortSignal.any([signal, stream.signal]),
    );
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      return response;
    }
    // Release before publishing EOF. A client can send its next request in
    // the same turn in which it reads the final event.
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(
      { flush: finish },
      undefined,
      { highWaterMark: 1 },
    );
    const result = new Response(readable, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    // The final event may still be buffered for the HTTP consumer. Its delivery
    // should not pin the session once the SDK has finished producing events.
    void response.body.pipeTo(writable, { signal }).catch((error) => {
      stream.abort(error);
      return finish();
    });
    streaming = true;
    return result;
  } finally {
    if (!streaming) await finish();
  }
}
