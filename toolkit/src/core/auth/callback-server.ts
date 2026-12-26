import { timingSafeEqual } from "node:crypto";
import { AuthenticationError, InternalError, NetworkError } from "../errors/index.js";

export interface LoopbackCallbackOptions {
  expectedState: string;
  port?: number;
  callbackPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LoopbackCallbackHandle {
  readonly redirectUri: string;
  readonly wait: Promise<{ code: string; state: string }>;
  close(): void;
}

/**
 * RFC 8252 exact loopback (`127.0.0.1`) OAuth 2.1 redirect listener.
 * Security properties:
 * - Restricts to `GET` on the exact callback path.
 * - Verifies `state` in constant time BEFORE inspecting `error` or `code`, ignoring
 *   stray/spoofed browser requests without aborting the active login flow.
 * - Gracefully drains the final HTTP response so the browser always receives the HTML page.
 */
export function startLoopbackCallbackServer(
  options: LoopbackCallbackOptions,
): LoopbackCallbackHandle {
  if (typeof Bun === "undefined") {
    throw new InternalError({
      subtype: "bun_required",
      message: "The synchronous callback listener requires Bun. Use the OAuth manager for Node.js.",
    });
  }
  return listen(options, (fetch) =>
    Bun.serve({ hostname: "127.0.0.1", port: options.port ?? 0, fetch }),
  );
}

// Node assigns the loopback port asynchronously. Both runtimes use the same
// callback state machine, including cancellation, state validation and drain.
export async function openLoopbackCallback(
  options: LoopbackCallbackOptions,
): Promise<LoopbackCallbackHandle> {
  if (typeof Bun !== "undefined") return startLoopbackCallbackServer(options);
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const server = createServer();
  server.listen(options.port ?? 0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new InternalError({ subtype: "callback_unavailable", message: "Missing loopback port" });
  }
  return listen(options, (handle) => {
    server.on("request", (request, response) => {
      const url = new URL(
        "http://127.0.0.1:" + address.port + (request.url?.startsWith("/") ? request.url : "/"),
      );
      const result = handle({ url: url.href, method: request.method ?? "" });
      response.writeHead(result.status, Object.fromEntries(result.headers));
      void result.text().then(
        (body) => response.end(body),
        () => response.destroy(),
      );
    });
    return {
      port: address.port,
      stop(force) {
        if (server.listening) server.close();
        if (force) server.closeAllConnections();
      },
    };
  });
}
function listen(
  options: LoopbackCallbackOptions,
  bind: (fetch: (request: Pick<Request, "url" | "method">) => Response) => {
    port?: number;
    stop(force: boolean): unknown;
  },
): LoopbackCallbackHandle {
  const callbackPath = options.callbackPath ?? "/callback";
  const timeoutMs = options.timeoutMs ?? 180_000;
  const expectedBuf = Buffer.from(options.expectedState, "utf8");

  let settled = false;
  let forceStopTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveWait!: (value: { code: string; state: string }) => void;
  let rejectWait!: (reason: unknown) => void;
  const wait = new Promise<{ code: string; state: string }>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });

  function stateMatches(candidate: string | null): boolean {
    if (!candidate) return false;
    const actualBuf = Buffer.from(candidate, "utf8");
    if (actualBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(actualBuf, expectedBuf);
  }

  const server = bind((request) => {
    const url = new URL(request.url);
    if (url.pathname !== callbackPath) {
      return new Response("Not Found", { status: 404 });
    }
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET" } });
    }
    if (settled) {
      return htmlResponse(200, "Authorization already processed. You may close this tab.");
    }

    const state = url.searchParams.get("state");
    // Always verify state FIRST. Stray or hostile requests with wrong/missing state get 400
    // without aborting the user's legitimate in-progress login.
    if (!stateMatches(state)) {
      return htmlResponse(400, "Invalid or missing state parameter. Waiting for valid callback.");
    }

    const error = url.searchParams.get("error");
    const errorDescription = url.searchParams.get("error_description");
    const code = url.searchParams.get("code");

    if (error) {
      finishError(
        new AuthenticationError({
          subtype: "authorization_denied",
          message: errorDescription || `OAuth authorization error: ${error}`,
        }),
        true,
      );
      return htmlResponse(400, "Authorization failed. You may return to your terminal.");
    }

    if (!code) {
      finishError(
        new AuthenticationError({
          subtype: "missing_code",
          message: "OAuth callback did not contain an authorization code",
        }),
        true,
      );
      return htmlResponse(400, "Missing authorization code.");
    }

    finishSuccess({ code, state: state! });
    return htmlResponse(200, "Login succeeded! You may close this browser tab.");
  });

  const timer = setTimeout(() => {
    finishError(
      new NetworkError({
        subtype: "callback_timeout",
        message: `OAuth browser login timed out after ${timeoutMs}ms`,
        retryable: true,
      }),
      false,
    );
  }, timeoutMs);

  const onAbort = () => {
    finishError(
      new NetworkError({
        subtype: "cancelled",
        message: "OAuth login was cancelled",
        retryable: false,
      }),
      false,
    );
  };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  function cleanup(gracefulDrain: boolean) {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    if (gracefulDrain) {
      // Allow the current HTTP response to flush cleanly before releasing the port.
      void server.stop(false);
      forceStopTimer = setTimeout(() => {
        void server.stop(true);
      }, 150);
      forceStopTimer.unref?.();
    } else {
      if (forceStopTimer) clearTimeout(forceStopTimer);
      void server.stop(true);
    }
  }

  function finishSuccess(value: { code: string; state: string }) {
    if (settled) return;
    settled = true;
    cleanup(true);
    resolveWait(value);
  }

  function finishError(error: unknown, gracefulDrain: boolean) {
    if (settled) return;
    settled = true;
    cleanup(gracefulDrain);
    rejectWait(error);
  }

  return {
    redirectUri: `http://127.0.0.1:${server.port}${callbackPath}`,
    wait,
    close() {
      if (!settled) {
        settled = true;
        cleanup(false);
      }
    },
  };
}

function htmlResponse(status: number, message: string): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>ai-kit OAuth</title><body style="font-family:system-ui;padding:2rem"><h2>${message}</h2></body>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}
