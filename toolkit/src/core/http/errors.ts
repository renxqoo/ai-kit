import {
  ApiError,
  AuthenticationError,
  AuthorizationError,
  NetworkError,
  PolicyError,
  ValidationError,
  type ErrorDetails,
} from "../errors/index.js";
import type { ToolHttpResponse } from "./types.js";

export function classifyHttpError(response: ToolHttpResponse): Error {
  const status = response.status;
  const payload =
    response.data && typeof response.data === "object" && !Array.isArray(response.data)
      ? (response.data as Record<string, unknown>)
      : undefined;
  const nestedError =
    payload?.error && typeof payload.error === "object" && !Array.isArray(payload.error)
      ? (payload.error as Record<string, unknown>)
      : undefined;

  const message =
    readNonEmptyString(nestedError?.message) ??
    readNonEmptyString(payload?.message) ??
    readNonEmptyString(payload?.error_description) ??
    readNonEmptyString(payload?.error) ??
    `HTTP ${status}`;
  const subtype =
    readNonEmptyString(nestedError?.subtype) ??
    readNonEmptyString(payload?.subtype) ??
    readNonEmptyString(payload?.code);
  const hint = readNonEmptyString(nestedError?.hint) ?? readNonEmptyString(payload?.hint);
  const details = extractDetails(nestedError?.details ?? payload?.details, response.headers);

  // A provider can veto retry at either level. It cannot force a retry of
  // an error that the protocol classifies as terminal.
  const veto = payload?.retryable === false || nestedError?.retryable === false;
  const common = { code: status, message, hint, details, ...(veto ? { retryable: false } : {}) };
  if (status === 401) {
    return new AuthenticationError({
      ...common,
      subtype: subtype ?? "unauthenticated",
      hint: hint ?? "Authenticate or refresh credentials and retry",
    });
  }
  if (status === 403) {
    if (subtype === "tool_disabled" || subtype === "policy_denied") {
      return new PolicyError({
        ...common,
        subtype,
        hint: hint ?? "Refresh your tool catalog to see currently enabled tools",
      });
    }
    return new AuthorizationError({
      ...common,
      subtype: subtype ?? (details?.missingScopes?.length ? "insufficient_scope" : "forbidden"),
    });
  }
  if (status === 400 || status === 422) {
    return new ValidationError({ ...common, subtype: subtype ?? "invalid_argument" });
  }
  if (status === 404) {
    return new ApiError({ ...common, subtype: subtype ?? "not_found" });
  }
  if (status === 409) {
    return new ApiError({
      ...common,
      subtype: subtype ?? "conflict",
      retryable: !veto && subtype !== "catalog_outdated" && subtype !== "idempotency_conflict",
      details: subtype === "catalog_outdated" ? { ...details, catalogOutdated: true } : details,
    });
  }
  if (status === 429) {
    const retryAfter = response.headers["retry-after"];
    return new ApiError({
      ...common,
      subtype: subtype ?? "rate_limited",
      retryable: !veto,
      hint: hint ?? (retryAfter ? `Retry after ${retryAfter}` : "Rate limited; retry shortly"),
    });
  }
  return new ApiError({
    ...common,
    subtype: subtype ?? (status >= 500 ? "server_error" : "http_error"),
    retryable: !veto && status >= 500,
  });
}

function extractDetails(raw: unknown, headers: Record<string, string>): ErrorDetails | undefined {
  const details: ErrorDetails =
    raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as ErrorDetails) } : {};

  // Parse RFC 6750 §3.1 `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."`
  const wwwAuth = headers["www-authenticate"];
  if (wwwAuth && /insufficient_scope/i.test(wwwAuth)) {
    const scopeMatch = /\bscope="([^"]+)"/i.exec(wwwAuth);
    if (scopeMatch?.[1] && !details.missingScopes) {
      details.missingScopes = scopeMatch[1].split(/\s+/).filter(Boolean);
    }
  }

  return Object.keys(details).length > 0 ? details : undefined;
}

export function classifyNetworkError(
  cause: unknown,
  callerSignal: AbortSignal | undefined,
  deadline: AbortSignal,
  timeoutMs: number,
  failure?: { subtype: string; message: string },
): NetworkError {
  if (callerSignal?.aborted) {
    return new NetworkError({
      subtype: "cancelled",
      message: "Request was cancelled by caller",
      retryable: false,
      cause: callerSignal.reason ?? cause,
    });
  }
  if (deadline.aborted) {
    return new NetworkError({
      subtype: "timeout",
      message: `Request timed out after ${timeoutMs}ms`,
      retryable: true,
      cause,
    });
  }
  return new NetworkError({
    subtype: failure?.subtype ?? "connection_error",
    message:
      failure?.message ??
      (cause instanceof Error ? `Network error: ${cause.message}` : "Network error"),
    retryable: true,
    cause,
  });
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** Parse RFC 9110 `Retry-After` header (delta-seconds or HTTP-date) into delay milliseconds. */
export function parseRetryAfterMs(
  header: string | undefined,
  now = Date.now(),
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, timestamp - now);
}
