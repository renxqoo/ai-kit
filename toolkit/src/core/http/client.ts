import { observe } from "../store/concurrency.js";
import { positiveLimit } from "./limits.js";
import { DEFAULT_MAX_REQUEST_BYTES } from "./body.js";
import { fetchBounded, type FetchLike } from "./transport.js";
import { NetworkError } from "../errors/index.js";
import { classifyHttpError } from "./errors.js";
import { prepareRequest, validateTimeoutMs } from "./request.js";
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  decodeResponse,
  decodeText,
  validateResponseLimit,
} from "./response.js";
import { fetchStream } from "./stream.js";
import type {
  ToolHttpClient,
  ToolHttpRequest,
  ToolHttpResponse,
  ToolHttpStreamRequest,
  ToolHttpStreamResponse,
} from "./types.js";

export const DEFAULT_TIMEOUT_MS = 30_000;

export interface HttpObservation {
  method: ToolHttpRequest["method"];
  origin: string;
  status?: number;
  durationMs: number;
}

export interface HttpClientOptions {
  onHttp?: (event: HttpObservation) => void;
  baseUrl?: string;
  defaultHeaders?: Record<string, string>;
  timeoutMs?: number;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  /** Default `"error"` to prevent silent SSRF redirects; set `"follow"` only when explicitly required. */
  redirect?: "error" | "follow";
  fetch?: FetchLike;
  beforeRequest?: (
    request: Readonly<ToolHttpRequest>,
  ) => Promise<ToolHttpRequest> | ToolHttpRequest;
}

export function createHttpClient(options: HttpClientOptions = {}): ToolHttpClient {
  const fetchImpl: FetchLike = options.fetch ?? globalThis.fetch;
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRequestBytes = positiveLimit(
    options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
    "maxRequestBytes",
  );
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const redirectMode = options.redirect ?? "error";
  validateTimeoutMs(defaultTimeoutMs);
  validateResponseLimit(maxResponseBytes);

  function send<T>(raw: ToolHttpRequest, stream: false): Promise<ToolHttpResponse<T>>;
  function send(raw: ToolHttpStreamRequest, stream: true): Promise<ToolHttpStreamResponse>;
  async function send<T>(
    raw: ToolHttpRequest | ToolHttpStreamRequest,
    stream: boolean,
  ): Promise<ToolHttpResponse<T> | ToolHttpStreamResponse> {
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

    const { headers, body, url } = prepareRequest(
      req,
      options.baseUrl,
      options.defaultHeaders,
      maxRequestBytes,
    );
    const start = options.onHttp ? performance.now() : 0;
    let status: number | undefined;
    try {
      const init = {
        method: req.method,
        headers,
        body,
        signal: req.signal,
        redirect: redirectMode,
        ...(body instanceof ReadableStream ? { duplex: "half" as const } : {}),
      };
      if (stream) {
        const { idleTimeoutMs, maxBytes, maxEvents } = raw as ToolHttpStreamRequest;
        const response = await fetchStream(fetchImpl, url, init, {
          timeoutMs,
          idleTimeoutMs,
          maxBytes,
          maxEvents,
        });
        status = response.status;
        if (status >= 400 && !req.allowHttpErrors) {
          const data = decodeText(await response.text(), status);
          throw classifyHttpError({ status, headers: response.headers, data });
        }
        return response;
      }
      const { response: res, bytes } = await fetchBounded(
        fetchImpl,
        url,
        init,
        timeoutMs,
        maxResponseBytes,
      );
      status = res.status;
      // Error envelopes carry the provider's retry decision even for binary downloads.
      if (status >= 400 && !req.allowHttpErrors)
        throw classifyHttpError(decodeResponse(res, bytes));
      return decodeResponse<T>(res, bytes, "responseType" in req ? req.responseType : undefined);
    } finally {
      // Never expose headers, credentials, query, path parameters or bodies to diagnostics.
      if (options.onHttp) {
        void observe(() =>
          options.onHttp!({
            method: req.method,
            origin: new URL(url).origin,
            status,
            durationMs: performance.now() - start,
          }),
        );
      }
    }
  }
  const request = <T = unknown>(raw: ToolHttpRequest) => send<T>(raw, false);
  return {
    request,
    stream: (raw) => send(raw, true),
    get: (path, opts) => request({ ...opts, method: "GET", path }),
    post: (path, body, opts) => request({ ...opts, method: "POST", path, body }),
    put: (path, body, opts) => request({ ...opts, method: "PUT", path, body }),
    patch: (path, body, opts) => request({ ...opts, method: "PATCH", path, body }),
    delete: (path, opts) => request({ ...opts, method: "DELETE", path }),
  };
}
