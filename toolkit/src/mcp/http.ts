import { randomUUID } from "node:crypto";
import {
  buildWwwAuthenticateHeader,
  createProtectedResourceMetadata,
  createRequestBearerResolver,
  extractBearerToken,
  type AuthResolver,
} from "../core/auth/bearer-entry.js";
import { AiKitError, type SerializedError } from "../core/errors/index.js";
import type { AuthIdentity } from "../core/tool/index.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { attachAuthResolver, createMcpServer } from "./bridge.js";
import type { HttpMcpController, HttpMcpHandlerOptions } from "./types.js";

const DEFAULT_MAX_SESSIONS = 1000;
const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60 * 1000;

interface ActiveSession {
  activePosts: number;
  readonly subject: string | null;
  readonly server: McpServer;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  lastActiveAt: number;
}

/**
 * Remote multi-tenant Streamable HTTP MCP adapter for `Bun.serve`:
 * - Zero `bun:sqlite` / `node:fs` imports (imports strictly from stateless `@myriosx/toolkit/core` subpaths).
 * - Stateless by default (horizontal scaling, supports both JSON and streaming SSE cleanly).
 * - Optional stateful mode (`stateful: true`) with bounded sessions, idle eviction, strict
 *   subject isolation, race-free per-request `authInfo`, and SSE `notifications/tools/list_changed`.
 * - RFC 9728 Protected Resource Metadata + RFC 6750 compliant 401/503 responses.
 */
export function createHttpMcpHandler(options: HttpMcpHandlerOptions): HttpMcpController {
  const mcpPath = options.mcpPath ?? "/mcp";
  const healthPath = options.healthPath ?? "/healthz";
  const stateful = options.stateful ?? false;
  const enableJsonResponse = options.enableJsonResponse ?? !stateful;
  const maxSessions =
    typeof options.maxSessions === "number" && Number.isFinite(options.maxSessions)
      ? Math.max(1, Math.floor(options.maxSessions))
      : DEFAULT_MAX_SESSIONS;
  const idleTtlMs =
    typeof options.sessionIdleTtlMs === "number" && Number.isFinite(options.sessionIdleTtlMs)
      ? Math.max(1, Math.floor(options.sessionIdleTtlMs))
      : DEFAULT_SESSION_IDLE_TTL_MS;

  const protectedResourceMetadata = options.oauth
    ? createProtectedResourceMetadata({
        resource: options.oauth.resource,
        authorizationServers: options.oauth.authorizationServers,
        scopesSupported: options.oauth.scopesSupported,
        resourceName: options.oauth.resourceName ?? options.name,
        resourceDocumentation: options.oauth.resourceDocumentation,
      })
    : undefined;

  const configuredMetadataUrl = options.oauth
    ? deriveResourceMetadataUrl(options.oauth.resource, mcpPath)
    : undefined;
  const configuredMetadataPath = configuredMetadataUrl
    ? safePathname(configuredMetadataUrl)
    : undefined;

  const sessions = new Map<string, ActiveSession>();
  let pendingSessions = 0;
  let closed = false;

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

  const sweepTimer = stateful
    ? setInterval(
        () => {
          sweepExpired();
        },
        Math.min(60_000, Math.max(100, Math.floor(idleTtlMs / 2))),
      )
    : undefined;
  sweepTimer?.unref?.();

  function validateDnsRebinding(request: Request): Response | null {
    if (options.allowedHosts?.length) {
      const host = request.headers.get("host");
      if (!host || !options.allowedHosts.includes(host)) {
        return jsonErrorResponse(403, {
          type: "authorization",
          subtype: "forbidden_host",
          code: 403,
          message: "Host header is not allowed",
        });
      }
    }
    if (options.allowedOrigins?.length) {
      const origin = request.headers.get("origin");
      if (origin && !options.allowedOrigins.includes(origin)) {
        return jsonErrorResponse(403, {
          type: "authorization",
          subtype: "forbidden_origin",
          code: 403,
          message: "Origin header is not allowed",
        });
      }
    }
    return null;
  }

  function transportSecurityOptions() {
    const enable = Boolean(options.allowedOrigins?.length || options.allowedHosts?.length);
    return {
      ...(enable ? { enableDnsRebindingProtection: true } : {}),
      ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
      ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
    };
  }

  function unauthorizedResponse(
    request: Request,
    opts: { missingToken: boolean; reason: string },
  ): Response {
    const metadataUrl =
      configuredMetadataUrl ??
      `${new URL(request.url).origin}/.well-known/oauth-protected-resource${mcpPath === "/" ? "" : mcpPath}`;

    // RFC 6750 §3.1: omit `error` / `error_description` when client supplied no credentials at all.
    const wwwAuth = buildWwwAuthenticateHeader(metadataUrl, {
      scope: options.oauth?.scopesSupported?.join(" "),
      ...(opts.missingToken ? {} : { error: "invalid_token", errorDescription: opts.reason }),
    });

    return jsonErrorResponse(
      401,
      {
        type: "authentication",
        subtype: "unauthenticated",
        code: 401,
        message: opts.reason,
      },
      { "www-authenticate": wwwAuth },
    );
  }

  function buildAuthInfo(
    identity: AuthIdentity | null,
    resolver?: AuthResolver,
  ): AuthInfo | undefined {
    if (!resolver) return undefined;
    const info: AuthInfo = {
      token: identity?.token ?? "",
      clientId: identity?.subject ?? "anonymous",
      scopes: [...(identity?.scopes ?? [])],
      ...(identity?.expiresAt !== undefined
        ? { expiresAt: Math.floor(identity.expiresAt / 1000) }
        : {}),
    };
    return attachAuthResolver(info, resolver);
  }

  async function authenticateRequest(
    request: Request,
  ): Promise<
    | { ok: true; identity: AuthIdentity | null; resolver?: AuthResolver; authInfo?: AuthInfo }
    | { ok: false; response: Response }
  > {
    if (!options.oauth) {
      const resolver = options.auth;
      return { ok: true, identity: null, resolver, authInfo: buildAuthInfo(null, resolver) };
    }
    const token = extractBearerToken(request);
    if (!token) {
      return {
        ok: false,
        response: unauthorizedResponse(request, {
          missingToken: true,
          reason: "Missing Bearer token",
        }),
      };
    }

    let identity: AuthIdentity | null;
    try {
      identity = await options.oauth.verifyBearer(token, request.signal);
    } catch (error) {
      // Transient AS / introspection / JWKS outage must return 503, NEVER 401 invalid_token,
      // and must NOT leak raw internal exception text to unauthenticated callers.
      const retryable = !(error instanceof AiKitError && error.retryable === false);
      return {
        ok: false,
        response: jsonErrorResponse(
          503,
          {
            type: "network",
            subtype: "auth_verifier_unavailable",
            code: 503,
            message: "Authentication verification service temporarily unavailable",
            retryable,
          },
          retryable ? { "retry-after": "5" } : undefined,
        ),
      };
    }

    if (!identity) {
      return {
        ok: false,
        response: unauthorizedResponse(request, {
          missingToken: false,
          reason: "Invalid or expired Bearer token",
        }),
      };
    }

    const resolver = createRequestBearerResolver(identity);
    return {
      ok: true,
      identity,
      resolver,
      authInfo: buildAuthInfo(identity, resolver),
    };
  }

  async function handleStateless(request: Request, authInfo?: AuthInfo): Promise<Response> {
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
      enableJsonResponse,
      ...transportSecurityOptions(),
    });
    const server = createMcpServer(options, "mcp-http");
    await server.connect(transport);

    return servePost(transport, request, authInfo, () => server.close().catch(() => {}));
  }

  function serveSession(session: ActiveSession, request: Request, authInfo?: AuthInfo) {
    // A standalone GET is a notification subscription, not an active tool call.
    if (request.method !== "POST") {
      session.lastActiveAt = Date.now();
      return session.transport.handleRequest(request, { authInfo });
    }
    session.activePosts++;
    return servePost(session.transport, request, authInfo, () => {
      session.activePosts--;
      session.lastActiveAt = Date.now();
    });
  }

  async function handleStateful(
    request: Request,
    identity: AuthIdentity | null,
    authInfo?: AuthInfo,
  ): Promise<Response> {
    if (closed) {
      return jsonErrorResponse(503, {
        type: "network",
        subtype: "server_shutting_down",
        code: 503,
        message: "MCP server is shutting down",
        retryable: true,
      });
    }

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
      return serveSession(existing, request, authInfo);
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
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => sessionId,
        enableJsonResponse,
        ...transportSecurityOptions(),
        onsessionclosed: () => {
          sessions.delete(sessionId);
        },
      });
      server = createMcpServer(options, "mcp-http");
      const active: ActiveSession = {
        activePosts: 0,
        subject: callerSubject,
        server,
        transport,
        lastActiveAt: Date.now(),
      };
      transport.onclose = () => {
        sessions.delete(sessionId);
      };

      await server.connect(transport);
      if (closed) {
        releaseReservation();
        await server.close().catch(() => {});
        return jsonErrorResponse(503, {
          type: "network",
          subtype: "server_shutting_down",
          code: 503,
          message: "MCP server is shutting down",
          retryable: true,
        });
      }
      sessions.set(sessionId, active);
      releaseReservation();

      const response = await serveSession(active, request, authInfo);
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
    protectedResourceMetadata,

    async fetch(request: Request): Promise<Response> {
      const { pathname } = new URL(request.url);

      if (pathname === healthPath && request.method === "GET") {
        return Response.json({
          ok: true,
          name: options.name,
          version: options.version,
          mode: stateful ? "stateful" : "stateless",
          activeSessions: sessions.size,
        });
      }

      if (
        protectedResourceMetadata &&
        (pathname === "/.well-known/oauth-protected-resource" ||
          pathname === `/.well-known/oauth-protected-resource${mcpPath === "/" ? "" : mcpPath}` ||
          (configuredMetadataPath !== undefined && pathname === configuredMetadataPath)) &&
        request.method === "GET"
      ) {
        return Response.json(protectedResourceMetadata, {
          headers: { "cache-control": "public, max-age=300" },
        });
      }

      if (pathname !== mcpPath) {
        return jsonErrorResponse(404, {
          type: "api",
          subtype: "not_found",
          code: 404,
          message: "Not Found",
        });
      }

      // Enforce DNS rebinding protection BEFORE Bearer verification and session lookup.
      const rebindingRejected = validateDnsRebinding(request);
      if (rebindingRejected) return rebindingRejected;

      const authResult = await authenticateRequest(request);
      if (!authResult.ok) return authResult.response;

      return stateful
        ? handleStateful(request, authResult.identity, authResult.authInfo)
        : handleStateless(request, authResult.authInfo);
    },

    async notifyToolsChanged(identity?: AuthIdentity | null): Promise<number> {
      // Broadcast invalidation when identity is omitted; subject-scoped when identity is provided.
      await options.runtime.catalog.invalidate?.(
        identity ? { subject: identity.subject, token: "" } : identity,
      );

      let notified = 0;
      for (const session of sessions.values()) {
        if (identity !== undefined) {
          const targetSubject = identity?.subject ?? null;
          if (session.subject !== targetSubject) continue;
        }
        if (!session.server.isConnected()) continue;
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
      closed = true;
      if (sweepTimer) clearInterval(sweepTimer);
      const closing = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(closing.map((s) => s.server.close()));
    },
  };
}

function jsonErrorResponse(
  status: number,
  error: SerializedError,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function deriveResourceMetadataUrl(resource: string, mcpPath: string): string | undefined {
  try {
    const parsed = new URL(resource);
    const resourcePath = parsed.pathname.replace(/\/+$/, "");
    const suffix = resourcePath || (mcpPath === "/" ? "" : mcpPath);
    return `${parsed.origin}/.well-known/oauth-protected-resource${suffix}`;
  } catch {
    return undefined;
  }
}

function safePathname(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return undefined;
  }
}

// JSON settles with the response, but POST SSE returns its headers before
// execution completes. Keep the server/session active until EOF or cancellation.
async function servePost(
  transport: WebStandardStreamableHTTPServerTransport,
  request: Request,
  authInfo: AuthInfo | undefined,
  onDone: () => void | Promise<void>,
): Promise<Response> {
  let streaming = false;
  try {
    const response = await transport.handleRequest(request, { authInfo });
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      return response;
    }
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(
      undefined,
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
    void response.body.pipeTo(writable).then(onDone, onDone);
    streaming = true;
    return result;
  } finally {
    if (!streaming) await onDone();
  }
}
