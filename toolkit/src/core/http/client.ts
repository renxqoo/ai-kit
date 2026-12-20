import {
  ApiError,
  AuthenticationError,
  AuthorizationError,
  InternalError,
  NetworkError,
  PolicyError,
  ValidationError,
  type ErrorDetails,
} from "../errors/index.js";
import type { ToolHttpClient, ToolHttpRequest, ToolHttpResponse } from "./types.js";

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface HttpClientOptions {
  baseUrl?: string;
  defaultHeaders?: Record<string, string>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Default `"error"` to prevent silent SSRF redirects; set `"follow"` only when explicitly required. */
  redirect?: "error" | "follow";
  fetch?: FetchLike;
  beforeRequest?: (
    request: Readonly<ToolHttpRequest>,
  ) => Promise<ToolHttpRequest> | ToolHttpRequest;
}

export function validateTimeoutMs(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new ValidationError({
      subtype: "invalid_timeout",
      message: `timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`,
      details: { param: "timeoutMs" },
    });
  }
}

/** RFC 6749 §2.3.1 Basic Auth header (form-encodes each credential component before joining with ':'). */
export function encodeBasicAuth(clientId: string, clientSecret: string): string {
  const encId = encodeFormComponent(clientId);
  const encSecret = encodeFormComponent(clientSecret);
  return `Basic ${Buffer.from(`${encId}:${encSecret}`).toString("base64")}`;
}

export function encodeFormComponent(value: string): string {
  return new URLSearchParams({ x: value }).toString().slice(2);
}

export function joinUrl(baseUrl: string | undefined, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  if (!baseUrl) {
    throw new ValidationError({
      subtype: "missing_base_url",
      message: `Relative path "${path}" requires a baseUrl`,
    });
  }
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

export function appendQuery(url: string, query?: Record<string, unknown>): string {
  if (!query) return url;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) params.append(key, stringifyQueryAtom(item));
      }
    } else {
      params.append(key, stringifyQueryAtom(value));
    }
  }
  const encoded = params.toString();
  if (!encoded) return url;
  const hashIndex = url.indexOf("#");
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
  const sep = base.includes("?") ? (/[?&]$/.test(base) ? "" : "&") : "?";
  return `${base}${sep}${encoded}${hash}`;
}

function stringifyQueryAtom(value: unknown): string {
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  return String(value);
}

export function mergeHeaders(
  ...groups: Array<Record<string, string> | undefined>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const group of groups) {
    if (!group) continue;
    for (const [key, value] of Object.entries(group)) {
      result[key.toLowerCase()] = value;
    }
  }
  return result;
}

/** Read a Response body up to `maxBytes` without buffering unbounded responses into memory. */
export async function readBoundedResponseBytes(
  res: Response,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) {
    await res.body?.cancel().catch(() => {});
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const declared = res.headers.get("content-length");
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new NetworkError({
      subtype: "response_too_large",
      message: `Response body exceeds maximum size of ${maxBytes} bytes`,
      retryable: false,
    });
  }
  if (!res.body) return new Uint8Array(0);

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      const { done, value } = await readWithSignal(reader, signal);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new NetworkError({
          subtype: "response_too_large",
          message: `Response body exceeds maximum size of ${maxBytes} bytes`,
          retryable: false,
        });
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function readWithSignal(
  reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
  signal?: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array }> {
  if (!signal) return reader.read();
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function createHttpClient(options: HttpClientOptions = {}): ToolHttpClient {
  const fetchImpl: FetchLike = options.fetch ?? globalThis.fetch;
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const redirectMode = options.redirect ?? "error";
  validateTimeoutMs(defaultTimeoutMs);

  const request = async <T = unknown>(raw: ToolHttpRequest): Promise<ToolHttpResponse<T>> => {
    const req = options.beforeRequest ? await options.beforeRequest(raw) : raw;
    const timeoutMs = req.timeoutMs ?? defaultTimeoutMs;
    validateTimeoutMs(timeoutMs);

    if (req.signal?.aborted) {
      throw new NetworkError({
        subtype: "cancelled",
        message: "Request was cancelled by caller",
        retryable: false,
        cause: req.signal.reason,
      });
    }

    const headers = mergeHeaders(options.defaultHeaders, req.headers);
    let body: RequestInit["body"];
    if (req.body !== undefined && req.method !== "GET") {
      if (
        typeof req.body === "string" ||
        req.body instanceof Uint8Array ||
        req.body instanceof URLSearchParams ||
        req.body instanceof FormData
      ) {
        body = req.body;
      } else {
        headers["content-type"] ??= "application/json";
        try {
          body = JSON.stringify(req.body);
        } catch (cause) {
          throw new InternalError({
            subtype: "serialization_error",
            message: "Request body is not JSON-serializable",
            cause,
          });
        }
      }
    }

    const url = appendQuery(joinUrl(options.baseUrl, req.path), req.query);
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, deadline]) : deadline;

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: req.method,
        headers,
        body,
        signal,
        redirect: redirectMode,
      });
    } catch (cause) {
      throw classifyNetworkError(cause, req.signal, deadline, timeoutMs);
    }

    let bytes: Uint8Array;
    try {
      bytes = await readBoundedResponseBytes(res, maxResponseBytes, signal);
    } catch (cause) {
      if (cause instanceof NetworkError) throw cause;
      throw classifyNetworkError(cause, req.signal, deadline, timeoutMs);
    }

    const responseHeaders: Record<string, string> = {};
    res.headers.forEach((val, key) => {
      responseHeaders[key.toLowerCase()] = val;
    });

    const mode = req.responseType ?? "json";
    let data: unknown;
    if (mode === "bytes") {
      data = bytes;
    } else {
      const text = new TextDecoder("utf-8").decode(bytes);
      if (mode === "text") {
        data = text;
      } else if (!text) {
        data = undefined;
      } else {
        try {
          data = JSON.parse(text);
        } catch (cause) {
          const ct = responseHeaders["content-type"] ?? "";
          if (res.status < 400 && /\bjson\b/i.test(ct)) {
            throw new InternalError({
              subtype: "invalid_json_response",
              message: "Upstream declared JSON content-type but returned invalid JSON",
              cause,
            });
          }
          data = text;
        }
      }
    }

    const response: ToolHttpResponse<T> = {
      status: res.status,
      headers: responseHeaders,
      data: data as T,
    };

    if (res.status >= 400 && !req.allowHttpErrors) {
      throw classifyHttpError(response);
    }
    return response;
  };

  return {
    request,
    get: (path, opts) => request({ ...opts, method: "GET", path }),
    post: (path, body, opts) => request({ ...opts, method: "POST", path, body }),
    put: (path, body, opts) => request({ ...opts, method: "PUT", path, body }),
    patch: (path, body, opts) => request({ ...opts, method: "PATCH", path, body }),
    delete: (path, opts) => request({ ...opts, method: "DELETE", path }),
  };
}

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

  if (status === 401) {
    return new AuthenticationError({
      subtype: subtype ?? "unauthenticated",
      code: 401,
      message,
      ...(payload?.retryable === false || nestedError?.retryable === false
        ? { retryable: false }
        : {}),
      hint: hint ?? "Authenticate or refresh credentials and retry",
      ...(details ? { details } : {}),
    });
  }
  if (status === 403) {
    if (subtype === "tool_disabled" || subtype === "policy_denied") {
      return new PolicyError({
        subtype,
        code: 403,
        message,
        hint: hint ?? "Refresh your tool catalog to see currently enabled tools",
        ...(details ? { details } : {}),
      });
    }
    const isInsufficientScope =
      subtype === "insufficient_scope" || Boolean(details?.missingScopes?.length);
    return new AuthorizationError({
      subtype: subtype ?? (isInsufficientScope ? "insufficient_scope" : "forbidden"),
      code: 403,
      message,
      ...(hint ? { hint } : {}),
      ...(details ? { details } : {}),
    });
  }
  if (status === 400 || status === 422) {
    return new ValidationError({
      subtype: subtype ?? "invalid_argument",
      code: status,
      message,
      ...(hint ? { hint } : {}),
      ...(details ? { details } : {}),
    });
  }
  if (status === 404) {
    return new ApiError({
      subtype: subtype ?? "not_found",
      code: 404,
      message,
      ...(hint ? { hint } : {}),
      ...(details ? { details } : {}),
    });
  }
  if (status === 409) {
    const mergedDetails: ErrorDetails | undefined =
      subtype === "catalog_outdated" ? { ...details, catalogOutdated: true } : details;
    return new ApiError({
      subtype: subtype ?? "conflict",
      code: 409,
      message,
      retryable: subtype !== "catalog_outdated" && subtype !== "idempotency_conflict",
      ...(mergedDetails ? { details: mergedDetails } : {}),
      ...(hint ? { hint } : {}),
    });
  }
  if (status === 429) {
    const retryAfter = response.headers["retry-after"];
    return new ApiError({
      subtype: subtype ?? "rate_limited",
      code: 429,
      message,
      retryable: true,
      hint: hint ?? (retryAfter ? `Retry after ${retryAfter}` : "Rate limited; retry shortly"),
      ...(details ? { details } : {}),
    });
  }
  return new ApiError({
    subtype: subtype ?? (status >= 500 ? "server_error" : "http_error"),
    code: status,
    message,
    retryable: status >= 500,
    ...(hint ? { hint } : {}),
    ...(details ? { details } : {}),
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

function classifyNetworkError(
  cause: unknown,
  callerSignal: AbortSignal | undefined,
  deadline: AbortSignal,
  timeoutMs: number,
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
    subtype: "connection_error",
    message: `Network error: ${cause instanceof Error ? cause.message : String(cause)}`,
    retryable: true,
    cause,
  });
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
