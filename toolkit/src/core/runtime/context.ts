import { observer } from "../store/concurrency.js";
import { positiveLimit } from "../http/limits.js";
import { DEFAULT_MAX_REQUEST_BYTES } from "../http/body.js";
import { validateTimeoutMs } from "../http/request.js";
import { validateResponseLimit } from "../http/response.js";
import { PolicyError } from "../errors/index.js";
import { createHttpClient } from "../http/client.js";
import { joinUrl, mergeHeaders } from "../http/request.js";
import type { ToolHttpRequest } from "../http/types.js";
import { assertSafeIdempotencyHeader } from "../tool/contract.js";
import type { ToolExecutionContext } from "../tool/types.js";
import type {
  CreateRuntimeOptions,
  InvokeHookEvent,
  InvokeRequest,
  RuntimePlugin,
} from "./types.js";

/** Resolve stable gateway configuration once, and bind identity and cancellation per attempt. */
export function createContextFactory(
  options: CreateRuntimeOptions,
  plugins: readonly RuntimePlugin[],
) {
  const maxRequestBytes = positiveLimit(
    options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
    "maxRequestBytes",
  );
  if (options.timeoutMs !== undefined) validateTimeoutMs(options.timeoutMs);
  if (options.maxResponseBytes !== undefined) validateResponseLimit(options.maxResponseBytes);
  const gateway = options.catalog?.gateway;
  const baseUrl = options.baseUrl ?? gateway?.baseUrl;
  const baseOrigin = parseOrigin(baseUrl);

  return function createContext(
    event: InvokeHookEvent,
    { onProgress, onHttp }: Pick<InvokeRequest, "onProgress" | "onHttp">,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): ToolExecutionContext {
    const { tool, auth, channel, dryRun, traceId } = event;
    const readOnly = tool.source === "local" && dryRun;
    let cachedHttp: ToolExecutionContext["http"] | undefined;
    const getHttp = (): ToolExecutionContext["http"] =>
      (cachedHttp ??= createHttpClient({
        onHttp,
        baseUrl,
        timeoutMs: options.timeoutMs,
        maxRequestBytes,
        maxResponseBytes: options.maxResponseBytes,
        fetch: options.fetch ?? gateway?.fetch,
        beforeRequest: async (rawReq) => {
          if (readOnly) assertPreviewRequest(rawReq);
          let current: ToolHttpRequest = withRequestSignal(
            { ...rawReq, headers: { ...rawReq.headers } },
            signal,
          );

          // Strictly scope gateway Bearer token to the configured `baseUrl` origin.
          if (auth?.token && isSameOriginTarget(baseUrl, baseOrigin, current.path)) {
            const hasExplicitAuth = Object.keys(current.headers ?? {}).some(
              (k) => k.toLowerCase() === "authorization",
            );
            if (!hasExplicitAuth) {
              current.headers = {
                ...current.headers,
                authorization: `Bearer ${auth.token}`,
              };
            }
          }

          const policy = tool.policy;
          const headerName =
            policy.mode === "write" ? (policy.idempotencyHeader ?? "idempotency-key") : undefined;
          const replay = policy.mode === "write" && policy.retryOn401 === true && !event.dryRun;
          if (idempotencyKey && headerName && current.method !== "GET") {
            assertSafeIdempotencyHeader(headerName);
            const lowerHeader = headerName.toLowerCase();
            const alreadySet = Object.keys(current.headers ?? {}).some(
              (k) => k.toLowerCase() === lowerHeader,
            );
            if (!alreadySet) {
              current.headers = { ...current.headers, [headerName]: idempotencyKey };
            }
          }

          for (const plugin of plugins) {
            if (plugin.beforeHttp) {
              const previousSignal = current.signal;
              current = withRequestSignal(await plugin.beforeHttp(current, event), previousSignal);
            }
          }
          if (readOnly) assertPreviewRequest(current);
          if (replay && headerName && current.method !== "GET") {
            // Check the exact normalized headers that the HTTP client will send after all plugins.
            const headers = mergeHeaders(current.headers);
            if (!idempotencyKey || headers[headerName.toLowerCase()] !== idempotencyKey) {
              throw new PolicyError({
                subtype: "idempotency_key_mismatch",
                message: "A replayable write must send the original idempotency key",
                retryable: false,
              });
            }
            return { ...current, headers };
          }
          return current;
        },
      }));

    const ctx = {
      ...(onProgress ? { onProgress: observer(onProgress) } : {}),
      maxRequestBytes,
      auth,
      channel,
      dryRun,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(signal ? { signal } : {}),
      traceId,
    } as ToolExecutionContext;
    Object.defineProperty(ctx, "http", {
      enumerable: true,
      configurable: false,
      get: getHttp,
    });
    return Object.freeze(ctx);
  };
}

/** Request and plugin cancellation can shorten the invocation, never extend it. */
function withRequestSignal(request: ToolHttpRequest, parent?: AbortSignal): ToolHttpRequest {
  if (!parent || request.signal === parent) return request;
  return {
    ...request,
    signal: request.signal ? AbortSignal.any([parent, request.signal]) : parent,
  };
}

function isSameOriginTarget(
  baseUrl: string | undefined,
  baseOrigin: string | null,
  path: string,
): boolean {
  if (!baseOrigin || !baseUrl) return false;
  try {
    return new URL(joinUrl(baseUrl, path)).origin === baseOrigin;
  } catch {
    return false;
  }
}

function parseOrigin(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return null;
  }
}

function assertPreviewRequest(request: ToolHttpRequest): void {
  if (request.method !== "GET") {
    throw new PolicyError({
      subtype: "dry_run_write_blocked",
      message: "Non-GET HTTP requests are forbidden during dry-run",
    });
  }
}
