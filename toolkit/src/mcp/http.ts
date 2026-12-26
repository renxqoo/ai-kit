import { prepareContent } from "./content.js";
import { ValidationError } from "../core/errors/index.js";
import { positiveLimit, createCapacity } from "../core/http/limits.js";
import type { AuthIdentity } from "../core/tool/contract-entry.js";
import { createHttpAccess } from "./http-access.js";
import { createSessions } from "./sessions.js";
import {
  servePost,
  type OnFinish,
  handleStateless,
  jsonErrorResponse,
  shuttingDown,
} from "./transport.js";
import type { HttpMcpController, HttpMcpHandlerOptions } from "./types.js";

export const DEFAULT_MAX_CONCURRENT_REQUESTS = 256;

/**
 * Remote multi-tenant Streamable HTTP MCP adapter for `Bun.serve`:
 * - Zero `bun:sqlite` / `node:fs` imports (imports strictly from stateless `@myriosx/toolkit/core` subpaths).
 * - Stateless by default (horizontal scaling, supports both JSON and streaming SSE cleanly).
 * - Optional stateful mode (`stateful: true`) with bounded sessions, idle eviction, strict
 *   subject isolation, race-free per-request `authInfo`, and SSE `notifications/tools/list_changed`.
 * - RFC 9728 Protected Resource Metadata + RFC 6750 compliant 401/503 responses.
 */
export function createHttpMcpHandler(
  options: HttpMcpHandlerOptions,
): HttpMcpController & { closeSubscriptions(): void } {
  const acquire = createCapacity(
    options.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS,
    "maxConcurrentRequests",
  );
  options = {
    ...options,
    maxRequestBytes: positiveLimit(options.maxRequestBytes ?? 4 * 1024 * 1024, "maxRequestBytes"),
  };
  const mcpPath = options.mcpPath ?? "/mcp";
  const healthPath = options.healthPath ?? "/healthz";
  if (
    mcpPath === healthPath ||
    [mcpPath, healthPath].some(
      (path) =>
        !path.startsWith("/") ||
        path.startsWith("//") ||
        /[?#]/.test(path) ||
        new URL(path, "http://localhost").pathname !== path,
    )
  )
    throw new ValidationError({
      subtype: "invalid_argument",
      message: "Expected distinct, encoded, absolute MCP and health paths",
    });
  prepareContent(options);
  const shutdown = new AbortController();
  // Bun may dispatch an already accepted GET after stop(false). Seal the
  // subscription path before closing its streams, while POSTs still drain.
  const subscriptions = new AbortController();
  const stopSubscriptions = AbortSignal.any([shutdown.signal, subscriptions.signal]);
  const {
    protectedResourceMetadata,
    configuredMetadataPath,
    validateDnsRebinding,
    authenticateRequest,
  } = createHttpAccess(options, mcpPath);
  const sessions = options.stateful ? createSessions(options, shutdown.signal) : undefined;
  let closing: Promise<void> | undefined;

  return {
    protectedResourceMetadata,

    async fetch(request: Request): Promise<Response> {
      const { pathname } = new URL(request.url);

      if (pathname === healthPath && request.method === "GET") {
        return Response.json({
          ok: true,
          name: options.name,
          version: options.version,
          mode: sessions ? "stateful" : "stateless",
          activeSessions: sessions?.count ?? 0,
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

      const stop = sessions && request.method === "GET" ? stopSubscriptions : shutdown.signal;
      if (stop.aborted) return shuttingDown();
      // Enforce DNS rebinding protection BEFORE Bearer verification and session lookup.
      const rebindingRejected = validateDnsRebinding(request);
      if (rebindingRejected) return rebindingRejected;

      const dispatch = async (onFinish: OnFinish, clientSignal: AbortSignal) => {
        const authResult = await authenticateRequest(request, stop, clientSignal);
        if (stop.aborted) return shuttingDown();
        if (!authResult.ok) return authResult.response;
        return sessions
          ? sessions.handle(request, authResult.identity, onFinish, authResult.authInfo)
          : handleStateless(options, shutdown.signal, request, onFinish, authResult.authInfo);
      };
      // Keep GET subscriptions and session DELETE independent of POST capacity.
      if (request.method !== "POST") return dispatch(() => {}, request.signal);
      const release = acquire();
      if (!release)
        return jsonErrorResponse(
          503,
          {
            type: "network",
            subtype: "capacity_exceeded",
            code: 503,
            message: "Maximum concurrent MCP requests reached",
            retryable: true,
          },
          { "retry-after": "1" },
        );
      return servePost(request.signal, dispatch, release);
    },

    async notifyToolsChanged(identity?: AuthIdentity | null): Promise<number> {
      if (shutdown.signal.aborted) return 0;
      // Broadcast invalidation when identity is omitted; subject-scoped when identity is provided.
      await options.runtime.catalog.invalidate?.(
        identity ? { subject: identity.subject, token: "" } : identity,
      );

      return sessions?.notify(identity) ?? 0;
    },

    closeSubscriptions() {
      subscriptions.abort();
      sessions?.closeSubscriptions();
    },
    close() {
      shutdown.abort();
      return (closing ??= sessions?.close() ?? Promise.resolve());
    },
  };
}
