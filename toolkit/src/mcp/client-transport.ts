import type { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  StdioClientTransport,
  type StdioServerParameters,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ErrorCode,
  McpError,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  AiKitError,
  ApiError,
  AuthenticationError,
  AuthorizationError,
  NetworkError,
  ValidationError,
} from "../core/errors/index.js";
import { waitWithSignal } from "../core/store/concurrency.js";
import { assertSafeHeaderValue } from "../core/tool/contract.js";
import { createPostPool } from "./client-http.js";
import { withDeadline } from "../core/tool/deadline.js";

export type McpEndpoint =
  | (StdioServerParameters & { url?: never })
  | {
      url: string | URL;
      command?: never;
      bearerToken?: string;
      authProvider?: OAuthClientProvider;
      /** Complete a pending OAuth authorization using the same provider and verifier. */
      authorizationCode?: string;
      fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
    };

export function invalid(message: string): never {
  throw new ValidationError({ subtype: "invalid_argument", message });
}

export function protocolFailure(error: unknown): AiKitError {
  if (error instanceof AiKitError) return error;
  const code =
    error instanceof StreamableHTTPError || error instanceof McpError ? error.code : undefined;
  if (code === 401 || error instanceof UnauthorizedError)
    return new AuthenticationError({
      subtype: "mcp_unauthorized",
      message: "MCP authentication required",
      code: 401,
    });
  if (code === 403)
    return new AuthorizationError({ subtype: "mcp_forbidden", message: "MCP access denied", code });
  if (code === ErrorCode.RequestTimeout)
    return new NetworkError({
      subtype: "execution_timeout",
      message: "MCP request timed out",
      retryable: false,
    });
  if (error instanceof StreamableHTTPError && code && code !== 404)
    return new ApiError({
      subtype: "mcp_http_error",
      code,
      message: "MCP endpoint returned HTTP " + code,
      retryable: false,
    });
  if (error instanceof Error && (error.name === "ZodError" || error.name === "$ZodError"))
    return new ApiError({
      subtype: "mcp_protocol_error",
      message: "Invalid MCP response",
      retryable: false,
    });
  if (error instanceof McpError && code !== ErrorCode.ConnectionClosed)
    return new ApiError({
      subtype: "mcp_protocol_error",
      code,
      message: "MCP request failed",
      retryable: false,
    });
  return new NetworkError({
    subtype: "mcp_connection_failed",
    code,
    message: "MCP connection failed",
    retryable: false,
  });
}

// The SDK also closes the transport itself if initialization fails after
// the endpoint allocated a session. Clean up before the SDK aborts its fetch.
class SessionTransport extends StreamableHTTPClientTransport {
  private closing?: Promise<void>;
  override close() {
    return (this.closing ??= (async () => {
      if (this.sessionId)
        await waitWithSignal(this.terminateSession(), AbortSignal.timeout(1000)).catch(() => {});
      await super.close();
    })());
  }
}

export function transportFactory(
  options: McpEndpoint,
  scope: AsyncLocalStorage<AbortSignal>,
  capacity: number,
) {
  if (options.url === undefined) {
    if (!options.command?.trim()) invalid("Supply a stdio command or an HTTP URL");
    return { open: () => new StdioClientTransport(options), close: () => {} };
  }
  if (options.command !== undefined) invalid("Choose one MCP transport");
  if (!URL.canParse(String(options.url))) invalid("Invalid MCP endpoint URL");
  const url = new URL(options.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
    invalid("Expected an HTTP endpoint without userinfo or fragment");
  const { bearerToken, authProvider, fetch } = options;
  if (bearerToken !== undefined) {
    assertSafeHeaderValue(bearerToken, "bearerToken");
    if (authProvider) invalid("Use either bearerToken or authProvider");
  }
  if (options.authorizationCode !== undefined && !authProvider)
    invalid("authorizationCode requires authProvider");
  const pool = fetch ? undefined : createPostPool(url, capacity);
  const send = fetch ?? pool!.fetch;
  return {
    close: () => pool?.close(),
    open: () =>
      new SessionTransport(url, {
        // The SDK otherwise only attaches its session-wide abort signal. A
        // stateless server cannot match cancellation sent on a separate POST.
        fetch: (input, init) => {
          const signal = scope.getStore();
          if (!signal || init?.method !== "POST") return send(input, init);
          return send(input, {
            ...init,
            signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal,
          });
        },
        authProvider,
        requestInit: {
          redirect: "error",
          headers: bearerToken ? { Authorization: "Bearer " + bearerToken } : undefined,
        },
      }),
  };
}

/** One transport per slot. A failed call is never replayed while replacing a session. */
export function connectionSlot(
  open: ReturnType<typeof transportFactory>["open"],
  timeoutMs: number,
  lifetime: AbortSignal,
  changed: () => void,
  authorizationCode?: string,
) {
  type Connection = { client: Client; users: number; closing?: Promise<void> };
  const live = new Set<Connection>();
  function dispose(connection: Connection) {
    return (connection.closing ??= connection.client
      .close()
      .catch(() => {})
      .finally(() => {
        live.delete(connection);
      }));
  }
  let active: Connection | undefined;
  let connecting: Promise<Connection> | undefined;
  let closed = false;
  async function connect() {
    const client = new Client({ name: "ai-kit", version: "1" });
    const transport = open();
    const connection = { client, users: 0 };
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => changed());
    client.onclose = () => {
      live.delete(connection);
      if (active === connection) {
        active = undefined;
        changed();
      }
    };
    try {
      await withDeadline({ timeoutMs }, lifetime, async (signal) => {
        if (authorizationCode && transport instanceof StreamableHTTPClientTransport) {
          await transport.finishAuth(authorizationCode);
          authorizationCode = undefined;
        }
        signal.throwIfAborted();
        await client.connect(transport, { signal, timeout: timeoutMs });
      });
      if (closed || !client.transport) throw new Error("Connection closed");
      live.add(connection);
      active = connection;
      return connection;
    } catch (error) {
      await client.close().catch(() => {});
      throw protocolFailure(error);
    }
  }
  return {
    load: 0,
    async get(signal: AbortSignal) {
      signal.throwIfAborted();
      if (closed) throw new NetworkError({ subtype: "mcp_closed", message: "MCP client closed" });
      if (!active) {
        connecting ??= connect().finally(() => {
          connecting = undefined;
        });
        await waitWithSignal(connecting, signal);
      }
      signal.throwIfAborted();
      const connection = active;
      if (!connection) throw protocolFailure(new Error("Connection closed"));
      connection.users++;
      return connection;
    },
    // Stop dispatching to a failed session immediately. Defer DELETE and
    // transport shutdown until all other requests using it have finished.
    reset(connection: Connection) {
      if (active !== connection) return;
      active = undefined;
      changed();
    },
    release(connection: Connection) {
      if (--connection.users === 0 && active !== connection) return dispose(connection);
    },
    async close() {
      closed = true;
      active = undefined;
      await Promise.all([...live].map(dispose));
      await connecting?.catch(() => {});
    },
  };
}
