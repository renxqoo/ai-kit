import { waitWithSignal } from "../store/concurrency.js";
import { InternalError, NetworkError, ValidationError } from "../errors/index.js";
import type { ToolHttpRequest, ToolHttpResponse } from "./types.js";

export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export function validateResponseLimit(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new ValidationError({
      subtype: "invalid_response_limit",
      message: "maxResponseBytes must be a nonnegative safe integer",
      details: { param: "maxResponseBytes" },
    });
  }
}

function tooLarge(maxBytes: number) {
  return new NetworkError({
    subtype: "response_too_large",
    message: `Response body exceeds maximum size of ${maxBytes} bytes`,
    retryable: false,
  });
}

/** Read a Response body up to `maxBytes` without buffering unbounded responses into memory. */
export async function readBoundedResponseBytes(
  res: Response,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  validateResponseLimit(maxBytes);
  if (signal?.aborted) {
    void res.body?.cancel().catch(() => {});
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const declared = res.headers.get("content-length");
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw tooLarge(maxBytes);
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
      signal?.throwIfAborted();
      const { done, value } = await waitWithSignal(reader.read(), signal);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw tooLarge(maxBytes);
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

/** A failing response can carry a structured error regardless of its media type. */
export function decodeText(text: string, status: number, contentType = ""): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch (cause) {
    if (status < 400 && /\bjson\b/i.test(contentType)) {
      throw new InternalError({
        subtype: "invalid_json_response",
        message: "Upstream declared JSON content-type but returned invalid JSON",
        cause,
      });
    }
    return text;
  }
}

export function decodeResponse<T>(
  res: Response,
  bytes: Uint8Array,
  mode: ToolHttpRequest["responseType"] = "json",
): ToolHttpResponse<T> {
  const responseHeaders: Record<string, string> = {};
  res.headers.forEach((val, key) => {
    responseHeaders[key.toLowerCase()] = val;
  });

  let data: unknown;
  if (mode === "bytes") {
    data = bytes;
  } else {
    const text = new TextDecoder("utf-8").decode(bytes);
    data = mode === "text" ? text : decodeText(text, res.status, responseHeaders["content-type"]);
  }

  return {
    status: res.status,
    headers: responseHeaders,
    data: data as T,
  };
}
