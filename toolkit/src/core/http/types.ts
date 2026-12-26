import type { FieldEncodings } from "./encoding.js";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ToolHttpRequest {
  method: HttpMethod;
  path: string;
  query?: Record<string, unknown>;
  queryEncoding?: FieldEncodings;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  allowHttpErrors?: boolean;
  responseType?: "json" | "text" | "bytes";
}

export interface ToolHttpResponse<T = unknown> {
  status: number;
  headers: Record<string, string>;
  data: T;
}

export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
  retry?: number;
  raw: string;
  receivedAtMs: number;
  malformed?: boolean;
}
export interface NdjsonRecord<T = unknown> {
  raw: string;
  data?: T;
  parseError?: string;
  receivedAtMs: number;
}
export interface StreamTiming {
  startedAt: number;
  headersAt: number;
  firstByteAt?: number;
  firstEventAt?: number;
  endedAt?: number;
  ttfbMs: number;
  ttftMs?: number;
  totalMs?: number;
  bytesRead: number;
  chunksRead: number;
  eventsRead: number;
  malformedFrames: number;
}
export interface ToolHttpStreamRequest extends Omit<ToolHttpRequest, "responseType"> {
  /** Maximum milliseconds to wait between consecutive stream chunks before aborting. */
  idleTimeoutMs?: number;
  /** Maximum total bytes to read from the stream (default 64 MiB). */
  maxBytes?: number;
  /** Maximum number of SSE/NDJSON events to parse from the stream. */
  maxEvents?: number;
}
export interface ToolHttpStreamResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  contentType: string;
  timing: StreamTiming;
  rawStream: ReadableStream<Uint8Array> | null;
  bytes(): AsyncIterable<Uint8Array>;
  sse(): AsyncIterable<SseEvent>;
  ndjson<T = unknown>(): AsyncIterable<NdjsonRecord<T>>;
  text(): Promise<string>;
  close(): Promise<void>;
}
export interface ToolHttpClient {
  request<T = unknown>(options: ToolHttpRequest): Promise<ToolHttpResponse<T>>;
  stream(options: ToolHttpStreamRequest): Promise<ToolHttpStreamResponse>;
  get<T = unknown>(
    path: string,
    options?: Omit<ToolHttpRequest, "method" | "path" | "body">,
  ): Promise<ToolHttpResponse<T>>;
  post<T = unknown>(
    path: string,
    body?: unknown,
    options?: Omit<ToolHttpRequest, "method" | "path" | "body">,
  ): Promise<ToolHttpResponse<T>>;
  put<T = unknown>(
    path: string,
    body?: unknown,
    options?: Omit<ToolHttpRequest, "method" | "path" | "body">,
  ): Promise<ToolHttpResponse<T>>;
  patch<T = unknown>(
    path: string,
    body?: unknown,
    options?: Omit<ToolHttpRequest, "method" | "path" | "body">,
  ): Promise<ToolHttpResponse<T>>;
  delete<T = unknown>(
    path: string,
    options?: Omit<ToolHttpRequest, "method" | "path">,
  ): Promise<ToolHttpResponse<T>>;
}
