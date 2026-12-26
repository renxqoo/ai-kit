import { NetworkError } from "../errors/index.js";
import { makeCancelledError, waitWithSignal } from "../store/concurrency.js";
import { positiveLimit } from "./limits.js";
import { classifyNetworkError } from "./errors.js";
import { validateTimeoutMs } from "./request.js";
import { validateResponseLimit } from "./response.js";
import { uploadFailure } from "./body.js";
import type { StreamTiming } from "./types.js";
import type { FetchLike } from "./transport.js";
import type { NdjsonRecord, SseEvent, ToolHttpStreamResponse } from "./types.js";
export const DEFAULT_MAX_STREAM_BYTES = 64 * 1024 * 1024;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 30000;
export interface FetchStreamOptions {
  timeoutMs: number;
  idleTimeoutMs?: number;
  maxBytes?: number;
  maxEvents?: number;
  signal?: AbortSignal;
}
export interface SseParseOptions {
  maxEvents?: number;
  onEvent?: (event: SseEvent) => void;
  onMalformed?: () => void;
  clock?: () => number;
}
export interface NdjsonParseOptions {
  maxEvents?: number;
  onRecord?: (record: NdjsonRecord) => void;
  onMalformed?: () => void;
  clock?: () => number;
}

// Decode across byte boundaries and consume CRLF as one delimiter even when split.
async function* lines(chunks: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let skipLF = false;
  for await (const chunk of chunks) {
    const text = decoder.decode(chunk, { stream: true });
    if (!text) continue;
    let start: number = skipLF && text[0] === "\n" ? 1 : 0;
    skipLF = false;
    for (let i = start; i < text.length; i++) {
      if (text[i] !== "\r" && text[i] !== "\n") continue;
      parts.push(text.slice(start, i));
      yield parts.join("");
      parts.length = 0;
      if (text[i] === "\r") {
        skipLF = i === text.length - 1;
        if (text[i + 1] === "\n") i++;
      }
      start = i + 1;
    }
    if (start < text.length) parts.push(text.slice(start));
  }
  parts.push(decoder.decode());
  const tail = parts.join("");
  if (tail) yield tail;
}

function eventLimit(limit?: number) {
  if (limit !== undefined) positiveLimit(limit, "maxEvents");
  let count = 0;
  return () => {
    if (limit !== undefined && ++count > limit)
      throw new NetworkError({
        subtype: "stream_event_limit",
        message: "Stream exceeded " + limit + " events",
        retryable: false,
      });
  };
}

export async function* parseSseStream(
  chunks: AsyncIterable<Uint8Array>,
  options: SseParseOptions = {},
): AsyncGenerator<SseEvent> {
  const check = eventLimit(options.maxEvents);
  const clock = options.clock ?? (() => performance.now());
  const raw: string[] = [];
  const data: string[] = [];
  let id: string | undefined;
  let event: string | undefined;
  let retry: number | undefined;
  let malformed = false;
  function flush(): SseEvent | undefined {
    if (!data.length && !malformed && event === undefined && retry === undefined) {
      raw.length = 0;
      return;
    }
    check();
    const record: SseEvent = {
      ...(event !== undefined ? { event } : {}),
      ...(id !== undefined ? { id } : {}),
      ...(retry !== undefined ? { retry } : {}),
      ...(malformed ? { malformed: true } : {}),
      data: data.join("\n"),
      raw: raw.join("\n"),
      receivedAtMs: clock(),
    };
    raw.length = data.length = 0;
    event = undefined;
    retry = undefined;
    malformed = false;
    options.onEvent?.(record);
    return record;
  }
  for await (const line of lines(chunks)) {
    if (!line) {
      const record = flush();
      if (record) yield record;
      continue;
    }
    if (line.startsWith(":")) continue;
    raw.push(line);
    const sep = line.indexOf(":");
    const name = sep < 0 ? line : line.slice(0, sep);
    const value = sep < 0 ? "" : line.slice(sep + 1).replace(/^ /, "");
    if (name === "data") data.push(value);
    else if (name === "event") event = value;
    else if (name === "id") {
      if (!value.includes("\0")) id = value;
    } else if (name === "retry" && /^\d+$/.test(value)) retry = Number(value);
    else {
      if (sep < 0) data.push(line);
      malformed = true;
      options.onMalformed?.();
    }
  }
  const final = flush();
  if (final) yield final;
}

export async function* parseNdjsonStream<T = unknown>(
  chunks: AsyncIterable<Uint8Array>,
  options: NdjsonParseOptions = {},
): AsyncGenerator<NdjsonRecord<T>> {
  const check = eventLimit(options.maxEvents);
  const clock = options.clock ?? (() => performance.now());
  for await (const line of lines(chunks)) {
    const raw = line.trim();
    if (!raw) continue;
    check();
    const record: NdjsonRecord<T> = { raw, receivedAtMs: clock() };
    try {
      record.data = JSON.parse(raw);
    } catch (error) {
      options.onMalformed?.();
      record.parseError = error instanceof Error ? error.message : String(error);
    }
    options.onRecord?.(record);
    yield record;
  }
}

/** The connection deadline ends at the headers. A separate deadline bounds each body read. */
export async function fetchStream(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  options: FetchStreamOptions,
): Promise<ToolHttpStreamResponse> {
  const idleMs = options.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_STREAM_BYTES;
  validateTimeoutMs(options.timeoutMs);
  validateTimeoutMs(idleMs);
  validateResponseLimit(maxBytes);
  if (options.maxEvents !== undefined) positiveLimit(options.maxEvents, "maxEvents");
  const caller = options.signal ?? init.signal ?? undefined;
  const deadline = new AbortController();
  const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs);
  const startedAt = performance.now();
  let res: Response;
  try {
    signal.throwIfAborted();
    const pending = fetchImpl(url, { redirect: "error", ...init, signal }).then((response) => {
      if (signal.aborted) void response.body?.cancel().catch(() => {});
      return response;
    });
    res = await waitWithSignal(pending, signal);
  } catch (cause) {
    const overflow = uploadFailure(init.body);
    if (overflow) throw overflow;
    if (!signal.aborted && cause instanceof NetworkError) throw cause;
    throw classifyNetworkError(cause, caller, deadline.signal, options.timeoutMs);
  } finally {
    clearTimeout(timer);
  }
  const headersAt = performance.now();
  const timing: StreamTiming = {
    startedAt,
    headersAt,
    ttfbMs: headersAt - startedAt,
    bytesRead: 0,
    chunksRead: 0,
    eventsRead: 0,
    malformedFrames: 0,
  };
  const headers = Object.fromEntries(res.headers);
  let reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "releaseLock" | "cancel"> | undefined;
  function onAbort() {
    void close();
  }
  async function close() {
    if (timing.endedAt !== undefined) return;
    timing.endedAt = performance.now();
    timing.totalMs = timing.endedAt - startedAt;
    caller?.removeEventListener("abort", onAbort);
    // Cancellation of a custom underlying source may never settle.
    if (reader) {
      void reader.cancel(caller?.reason).catch(() => {});
      reader.releaseLock();
    } else if (res.body && !res.body.locked) void res.body.cancel(caller?.reason).catch(() => {});
  }
  caller?.addEventListener("abort", onAbort, { once: true });
  if (caller?.aborted) onAbort();
  async function* bytes() {
    if (caller?.aborted) throw makeCancelledError("Stream cancelled", caller.reason);
    if (timing.endedAt !== undefined) return;
    if (!res.body) {
      await close();
      return;
    }
    const active = res.body.getReader();
    reader = active;
    try {
      while (timing.endedAt === undefined) {
        const idle = AbortSignal.timeout(idleMs);
        const readSignal = caller ? AbortSignal.any([caller, idle]) : idle;
        let result;
        try {
          result = await waitWithSignal(active.read(), readSignal);
          caller?.throwIfAborted();
        } catch (cause) {
          if (caller?.aborted) throw makeCancelledError("Stream cancelled", caller.reason);
          if (idle.aborted)
            throw new NetworkError({
              subtype: "stream_idle_timeout",
              message: "Stream idle for " + idleMs + "ms",
              retryable: true,
              cause,
            });
          throw new NetworkError({
            subtype: "stream_error",
            message: "Stream read failed",
            retryable: true,
            cause,
          });
        }
        if (result.done) return;
        if (!result.value.byteLength) continue;
        timing.firstByteAt ??= performance.now();
        timing.bytesRead += result.value.byteLength;
        timing.chunksRead++;
        if (timing.bytesRead > maxBytes)
          throw new NetworkError({
            subtype: "response_too_large",
            message: "Stream exceeded " + maxBytes + " bytes",
            retryable: false,
          });
        yield result.value;
      }
      if (caller?.aborted) throw makeCancelledError("Stream cancelled", caller.reason);
    } finally {
      await close();
    }
  }
  function received({ receivedAtMs }: { receivedAtMs: number }) {
    timing.eventsRead++;
    timing.firstEventAt ??= receivedAtMs;
    timing.ttftMs ??= receivedAtMs - startedAt;
  }
  const limits = {
    maxEvents: options.maxEvents,
    onMalformed() {
      timing.malformedFrames++;
    },
  };
  return {
    status: res.status,
    ok: res.ok,
    headers,
    contentType: headers["content-type"] ?? "",
    timing,
    rawStream: res.body,
    bytes,
    close,
    sse: () => parseSseStream(bytes(), { ...limits, onEvent: received }),
    ndjson: <T = unknown>() => parseNdjsonStream<T>(bytes(), { ...limits, onRecord: received }),
    async text() {
      const decoder = new TextDecoder();
      const chunks: string[] = [];
      for await (const chunk of bytes()) chunks.push(decoder.decode(chunk, { stream: true }));
      chunks.push(decoder.decode());
      return chunks.join("");
    },
  };
}
