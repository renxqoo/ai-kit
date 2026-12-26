import { uploadFailure } from "./body.js";
import { NetworkError } from "../errors/index.js";
import { waitWithSignal } from "../store/concurrency.js";
import { classifyNetworkError } from "./errors.js";
import { readBoundedResponseBytes } from "./response.js";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

// Only the transport knows the final deadline and any signal added by plugins.
// Checking at the source also covers fetch adapters that ignore cancellation.
const uploadSignals = new WeakMap<ReadableStream<Uint8Array>, AbortSignal>();
export function uploadSignal(stream: ReadableStream<Uint8Array>) {
  return uploadSignals.get(stream);
}

/** The deadline covers headers and body, including fetch implementations that ignore abort. */
export async function fetchBounded(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  maxBytes: number,
  failure?: { subtype: string; message: string },
) {
  const caller = init.signal ?? undefined;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  try {
    signal.throwIfAborted();
    if (init.body instanceof ReadableStream) uploadSignals.set(init.body, signal);
    const request = fetchImpl(url, { redirect: "error", ...init, signal }).then(
      async (response) => {
        // A response can arrive after the caller stopped waiting. The reader also
        // checks for an already aborted signal and releases such a body.
        const bytes = await readBoundedResponseBytes(response, maxBytes, signal);
        return { response, bytes };
      },
    );
    return await waitWithSignal(request, signal);
  } catch (cause) {
    const overflow = uploadFailure(init.body);
    if (overflow) throw overflow;
    if (!signal.aborted && cause instanceof NetworkError) throw cause;
    throw classifyNetworkError(cause, caller, deadline, timeoutMs, failure);
  }
}
