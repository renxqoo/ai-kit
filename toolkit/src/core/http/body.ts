import { InternalError, type ValidationError } from "../errors/index.js";
import { checkBytes } from "./limits.js";

export const DEFAULT_MAX_REQUEST_BYTES = 256 * 1024 * 1024;
// Fetch adapters can discard the cause of an errored request stream.
const failures = new WeakMap<ReadableStream, ValidationError>();
export function uploadFailure(body: RequestInit["body"]) {
  return body instanceof ReadableStream ? failures.get(body) : undefined;
}

const lengths = new WeakMap<ReadableStream, number>();

/** Only encoders that own the stream know its length. Never trust a caller's header. */
export function sizedStream(stream: ReadableStream<Uint8Array>, length: number) {
  lengths.set(stream, length);
  return stream;
}

function boundedStream(stream: ReadableStream<Uint8Array>, limit: number) {
  const length = lengths.get(stream);
  if (length !== undefined) {
    checkBytes(length, limit, "body");
    return stream;
  }
  let bytes = 0;
  const bounded: ReadableStream<Uint8Array> = stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        try {
          checkBytes(bytes, limit, "body");
        } catch (error) {
          failures.set(bounded, error as ValidationError);
          throw error;
        }
        controller.enqueue(chunk);
      },
    }),
  );
  return bounded;
}

/** Serialize once, then enforce the limit on the encoded bytes including multipart framing. */
export function prepareBody(
  body: unknown,
  headers: Record<string, string>,
  limit = DEFAULT_MAX_REQUEST_BYTES,
): RequestInit["body"] {
  if (body === undefined) return;
  if (body instanceof FormData) {
    const request = new Request("http://localhost/", { method: "POST", body });
    headers["content-type"] = request.headers.get("content-type")!;
    return boundedStream(request.body!, limit);
  }
  if (body instanceof ReadableStream) return boundedStream(body, limit);
  if (body instanceof Uint8Array) {
    checkBytes(body.byteLength, limit, "body");
    // Fetch accepts ArrayBuffer views. Snapshot shared memory after the size check.
    return body.buffer instanceof ArrayBuffer
      ? (body as Uint8Array<ArrayBuffer>)
      : new Uint8Array(body);
  }
  if (body instanceof URLSearchParams) {
    checkBytes(Buffer.byteLength(body.toString()), limit, "body");
    return body;
  }
  let encoded: string;
  if (typeof body === "string") encoded = body;
  else {
    headers["content-type"] ??= "application/json";
    try {
      encoded = JSON.stringify(body);
    } catch (cause) {
      throw new InternalError({
        subtype: "serialization_error",
        message: "Request body is not JSON-serializable",
        cause,
      });
    }
  }
  if (encoded !== undefined) checkBytes(Buffer.byteLength(encoded), limit, "body");
  return encoded;
}
