import { randomUUID } from "node:crypto";
import { sizedStream } from "../http/body.js";
import { invalidField } from "../http/encoding.js";
import { uploadSignal } from "../http/transport.js";
import type { UploadSource } from "./upload.js";

type Segment = UploadSource | Uint8Array;
const CHUNK = 256 * 1024;

// A pull borrows one slot for one read only. Never hold a slot while
// waiting for network backpressure. Keep queued requests free of file buffers.
const MAX_READS = 4;
let available = MAX_READS;
const pending = new Set<() => void>();

function waitForRead(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const grant = () => {
      signal.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = () => {
      pending.delete(grant);
      reject(signal.reason);
    };
    pending.add(grant);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function readChunk(
  source: UploadSource,
  offset: number,
  length: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (available > 0) available--;
  else await waitForRead(signal);
  try {
    signal.throwIfAborted();
    const bytes = await source.read(offset, length);
    signal.throwIfAborted();
    if (!bytes.length || bytes.length > length) invalidField("file");
    return bytes;
  } finally {
    const next = pending.values().next().value;
    if (next) {
      pending.delete(next);
      next();
    } else available++;
  }
}

function lengthOf(part: Segment) {
  return part instanceof Uint8Array ? part.byteLength : part.size;
}

/** A fresh stream per attempt. No file read until the transport requests a chunk. */
export function streamBody(parts: Segment[], headers: Record<string, string>) {
  const size = parts.reduce((sum, part) => sum + lengthOf(part), 0);
  if (!Number.isSafeInteger(size)) invalidField("file");
  headers["content-length"] = String(size);
  if (!size) return new Uint8Array();
  let index = 0,
    offset = 0;
  const cancelled = new AbortController();
  let signal: AbortSignal | undefined;
  const stream: ReadableStream<Uint8Array> = new ReadableStream<Uint8Array>(
    {
      cancel(reason) {
        cancelled.abort(reason);
      },
      async pull(controller) {
        while (index < parts.length) {
          const part = parts[index]!;
          const remaining = lengthOf(part) - offset;
          if (!remaining) {
            index++;
            offset = 0;
            continue;
          }
          const length = Math.min(CHUNK, remaining);
          let bytes: Uint8Array;
          if (part instanceof Uint8Array) bytes = part.subarray(offset, offset + length);
          else {
            if (!signal) {
              const deadline = uploadSignal(stream);
              if (deadline) signal = AbortSignal.any([cancelled.signal, deadline]);
            }
            bytes = await readChunk(part, offset, length, signal ?? cancelled.signal);
          }
          offset += bytes.length;
          controller.enqueue(bytes);
          return;
        }
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return sizedStream(stream, size);
}

function quoted(name: string) {
  return name
    .replaceAll("\\", "\\\\")
    .replaceAll('"', "%22")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

export function multipartWriter(headers: Record<string, string>) {
  const boundary = "ai-kit-" + randomUUID();
  headers["content-type"] = "multipart/form-data; boundary=" + boundary;
  const parts: Segment[] = [];
  return {
    append(name: string, data: Segment | string, type?: string, filename?: string) {
      let header =
        "--" + boundary + '\r\nContent-Disposition: form-data; name="' + quoted(name) + '"';
      if (filename !== undefined) header += '; filename="' + quoted(filename) + '"';
      if (type) header += "\r\nContent-Type: " + type;
      parts.push(
        Buffer.from(header + "\r\n\r\n"),
        typeof data === "string" ? Buffer.from(data) : data,
        Buffer.from("\r\n"),
      );
    },
    finish() {
      parts.push(Buffer.from("--" + boundary + "--\r\n"));
      return streamBody(parts, headers);
    },
  };
}
