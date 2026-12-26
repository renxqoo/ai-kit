import { NetworkError, ValidationError } from "../errors/index.js";
import { makeCancelledError, waitWithSignal } from "../store/concurrency.js";

export interface ExecutionLimit {
  timeoutMs: number;
  onTimeout?: () => Error;
}

export const MAX_TIMER_MS = 2_147_483_647;
export function duration(value: number, name: string) {
  if (!Number.isInteger(value) || value <= 0 || value > MAX_TIMER_MS) {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: `${name} must be an integer from 1 to ${MAX_TIMER_MS}`,
    });
  }
  return value;
}

// The whole operation shares one timer and signal, including any credential refresh.
// Racing the callback bounds the caller's wait even when a provider ignores cancellation.
export async function withDeadline<T>(
  limit: ExecutionLimit,
  parent: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parent?.aborted) throw makeCancelledError("Operation cancelled", parent.reason);
  const ms = duration(limit.timeoutMs, "timeoutMs");
  const deadline = performance.now() + ms;
  const controller = new AbortController();
  const timeout = () => {
    try {
      controller.abort(
        limit.onTimeout?.() ??
          new NetworkError({
            subtype: "execution_timeout",
            message: "Operation timed out",
            retryable: false,
          }),
      );
    } catch (error) {
      controller.abort(error);
    }
  };
  const cancel = () => controller.abort(makeCancelledError("Operation cancelled", parent?.reason));
  const { signal } = controller;
  parent?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(timeout, ms);
  try {
    const result = await waitWithSignal(operation(signal), signal);
    if (performance.now() >= deadline) timeout();
    signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", cancel);
  }
}
