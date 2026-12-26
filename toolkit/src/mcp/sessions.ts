import { positiveLimit } from "../core/http/limits.js";
import { randomUUID } from "node:crypto";
import { waitWithSignal } from "../core/store/concurrency.js";
import type { AuthIdentity } from "../core/tool/index.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer } from "./bridge.js";
import type { HttpMcpHandlerOptions } from "./types.js";
import {
  postResponse,
  jsonErrorResponse,
  type OnFinish,
  shuttingDown,
  transportOptions,
} from "./transport.js";

const DEFAULT_MAX_SESSIONS = 1000;
const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60 * 1000;

interface ActiveSession {
  activePosts: number;
  subscription?: symbol;
  pendingChange: boolean;
  readonly subject: string | null;
  readonly server: McpServer;
  readonly closed: AbortSignal;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  lastActiveAt: number;
}

// A web-standard host may cancel the response body without aborting the
// incoming request. Retire this stream before the next notification in either case.
function subscriptionResponse(session: ActiveSession, response: Response, signal: AbortSignal) {
  const reader = response.body!.getReader();
  const subscription = Symbol();
  session.subscription = subscription;
  const detach = () => {
    if (session.subscription === subscription) session.subscription = undefined;
    signal.removeEventListener("abort", abort);
  };
  const cancel = (reason: unknown) => {
    detach();
    return reader.cancel(reason);
  };
  const abort = () => void cancel(signal.reason).catch(() => {});
  void reader.closed.then(detach, detach);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel,
  });
  return new Response(body, response);
}

export function createSessions(options: HttpMcpHandlerOptions, shutdown: AbortSignal) {
  const maxSessions = positiveLimit(options.maxSessions ?? DEFAULT_MAX_SESSIONS, "maxSessions");
  const idleTtlMs = positiveLimit(
    options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS,
    "sessionIdleTtlMs",
  );

  const sessions = new Map<string, ActiveSession>();
  let pendingSessions = 0;

  function isExpired(session: ActiveSession, now: number) {
    return session.activePosts === 0 && now - session.lastActiveAt >= idleTtlMs;
  }

  function sweepExpired(now = Date.now()): void {
    for (const [id, session] of sessions.entries()) {
      if (isExpired(session, now)) {
        sessions.delete(id);
        void session.server.close().catch(() => {});
      }
    }
  }

  const sweepTimer = setInterval(
    () => sweepExpired(),
    Math.min(60_000, Math.max(100, Math.floor(idleTtlMs / 2))),
  );
  sweepTimer.unref?.();

  async function serveSession(
    session: ActiveSession,
    request: Request,
    onFinish: OnFinish,
    authInfo?: AuthInfo,
  ) {
    // A standalone GET is a notification subscription, not an active tool call.
    if (request.method !== "POST") {
      session.lastActiveAt = Date.now();
      const response = await session.transport.handleRequest(request, { authInfo });
      if (request.method === "GET" && response.ok && response.body) {
        const stream = subscriptionResponse(session, response, request.signal);
        if (session.pendingChange && session.subscription) {
          session.pendingChange = false;
          await session.server.server.sendToolListChanged().catch(() => {
            session.pendingChange = true;
          });
        }
        return stream;
      }
      return response;
    }
    session.activePosts++;
    onFinish(() => {
      session.activePosts--;
      session.lastActiveAt = Date.now();
    });
    try {
      // The SDK clears pending JSON response callbacks on transport close.
      // Settle those requests on both controller shutdown and session DELETE.
      return await waitWithSignal(
        postResponse(session.transport, request, authInfo),
        session.closed,
        "MCP session closed",
      );
    } catch (error) {
      if (!session.closed.aborted) throw error;
      return jsonErrorResponse(503, {
        type: "network",
        subtype: shutdown.aborted ? "server_shutting_down" : "session_closed",
        code: 503,
        message: "MCP session closed before the response was ready",
        hint: "Check whether the operation took effect before resubmitting it.",
        retryable: false,
      });
    }
  }

  async function handleStateful(
    request: Request,
    identity: AuthIdentity | null,
    onFinish: OnFinish,
    authInfo?: AuthInfo,
  ): Promise<Response> {
    const incomingSessionId = request.headers.get("mcp-session-id");
    const callerSubject = identity?.subject ?? null;

    if (incomingSessionId) {
      const existing = sessions.get(incomingSessionId);
      if (!existing) {
        return jsonErrorResponse(404, {
          type: "api",
          subtype: "session_not_found",
          code: 404,
          message: "Unknown MCP session",
        });
      }
      if (isExpired(existing, Date.now())) {
        sessions.delete(incomingSessionId);
        void existing.server.close().catch(() => {});
        return jsonErrorResponse(404, {
          type: "api",
          subtype: "session_expired",
          code: 404,
          message: "MCP session expired",
        });
      }
      // Strict per-subject isolation (handles empty/null subjects without failing open).
      if (existing.subject !== callerSubject) {
        return jsonErrorResponse(403, {
          type: "authorization",
          subtype: "session_forbidden",
          code: 403,
          message: "Session belongs to another subject",
        });
      }
      return serveSession(existing, request, onFinish, authInfo);
    }

    if (request.method !== "POST") {
      return jsonErrorResponse(400, {
        type: "validation",
        subtype: "missing_session_id",
        code: 400,
        message: "Missing Mcp-Session-Id header",
      });
    }

    if (sessions.size + pendingSessions >= maxSessions) {
      sweepExpired();
    }
    if (sessions.size + pendingSessions >= maxSessions) {
      return jsonErrorResponse(
        503,
        {
          type: "network",
          subtype: "session_capacity_exceeded",
          code: 503,
          message: "Maximum concurrent MCP sessions reached",
          retryable: true,
        },
        { "retry-after": "5" },
      );
    }

    const sessionId = randomUUID();
    pendingSessions++;
    let reserved = true;
    const releaseReservation = () => {
      if (reserved) {
        reserved = false;
        pendingSessions--;
      }
    };

    let server: McpServer | undefined;
    try {
      const closed = new AbortController();
      const removeSession = () => {
        sessions.delete(sessionId);
        closed.abort();
      };
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => sessionId,
        ...transportOptions(options),
        onsessionclosed: removeSession,
      });
      server = createMcpServer(options, "mcp-http");
      const active: ActiveSession = {
        activePosts: 0,
        pendingChange: false,
        subject: callerSubject,
        closed: closed.signal,
        server,
        transport,
        lastActiveAt: Date.now(),
      };
      transport.onclose = removeSession;

      await server.connect(transport);
      if (shutdown.aborted) {
        releaseReservation();
        await server.close().catch(() => {});
        return shuttingDown();
      }
      sessions.set(sessionId, active);
      releaseReservation();

      const response = await serveSession(active, request, onFinish, authInfo);
      if (response.status >= 400) {
        sessions.delete(sessionId);
        await server.close().catch(() => {});
      }
      return response;
    } catch (error) {
      releaseReservation();
      sessions.delete(sessionId);
      await server?.close().catch(() => {});
      throw error;
    }
  }

  return {
    get count() {
      return sessions.size;
    },
    handle: handleStateful,
    closeSubscriptions() {
      for (const session of sessions.values()) session.transport.closeStandaloneSSEStream();
    },
    async notify(identity?: AuthIdentity | null) {
      let notified = 0;
      for (const session of sessions.values()) {
        if (identity !== undefined) {
          const targetSubject = identity?.subject ?? null;
          if (session.subject !== targetSubject) continue;
        }
        if (!session.server.isConnected()) continue;
        // The SDK silently drops notifications before the standalone GET.
        // A single invalidation covers any number of changes in that gap.
        if (!session.subscription) {
          session.pendingChange = true;
          notified++;
          continue;
        }
        try {
          await session.server.server.sendToolListChanged();
          notified++;
        } catch {
          // Best-effort notification for active streams.
        }
      }
      return notified;
    },

    async close(): Promise<void> {
      clearInterval(sweepTimer);
      const closing = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(closing.map((s) => s.server.close()));
    },
  };
}
