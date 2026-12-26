import { InternalError, NetworkError } from "../errors/index.js";

/** Observability callbacks cannot interrupt the protocol or each other. */
export async function observe(callback: () => unknown) {
  try {
    await callback();
  } catch {
    // Best effort, including asynchronous observers.
  }
}

export function observer<T>(notify?: (event: T) => unknown) {
  return notify ? (event: T) => void observe(() => notify(event)) : undefined;
}

export function makeCancelledError(message: string, cause?: unknown): NetworkError {
  return new NetworkError({
    subtype: "cancelled",
    message,
    retryable: false,
    ...(cause !== undefined ? { cause } : {}),
  });
}

/** Stop waiting for a shared or uncooperative operation. Keep observing its eventual rejection. */
export async function waitWithSignal<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
  message?: string,
): Promise<T> {
  if (!signal) return pending;
  const result = Promise.withResolvers<T>();
  // Settle synchronously on abort, even if the operation's own abort listener
  // also rejects its promise during the same event.
  const stop = () =>
    result.reject(message ? makeCancelledError(message, signal.reason) : signal.reason);
  pending.then(result.resolve, result.reject);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  try {
    return await result.promise;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Sleep for `ms`, rejecting immediately with non-retryable `NetworkError("cancelled")` if `signal` aborts. */
export function sleepAbortable(
  ms: number,
  signal?: AbortSignal,
  cancelMessage = "Operation cancelled",
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(makeCancelledError(cancelMessage, signal.reason));
  }
  if (ms <= 0) return Promise.resolve();
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeCancelledError(cancelMessage, signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface KeyedMutexAcquireOptions {
  signal?: AbortSignal;
  /** High-resolution deadline (`performance.now()` epoch) by which the lock must be acquired. */
  deadlineMs?: number;
  cancelMessage?: string;
  onTimeout?: () => Error;
}

interface KeyedMutex {
  run<T>(key: string, fn: () => Promise<T> | T, options?: KeyedMutexAcquireOptions): Promise<T>;
}

/**
 * Per-key FIFO async mutex that honors `AbortSignal` and `deadlineMs` promptly while queued
 * without breaking mutual exclusion or leaking queue entries.
 */
export function createKeyedMutex(): KeyedMutex {
  const queues = new Map<string, Promise<unknown>>();

  return {
    async run<T>(
      key: string,
      fn: () => Promise<T> | T,
      options: KeyedMutexAcquireOptions = {},
    ): Promise<T> {
      const cancelMessage = options.cancelMessage ?? "Lock acquisition cancelled";
      const makeTimeoutError = () =>
        options.onTimeout?.() ??
        new InternalError({
          subtype: "lock_timeout",
          retryable: true,
          message: `Could not acquire lock "${key}" before deadline`,
        });

      if (options.signal?.aborted) {
        throw makeCancelledError(cancelMessage, options.signal.reason);
      }

      const prev = queues.get(key);
      // Uncontended fast-path: try-lock semantics allow `timeoutMs: 0` (`deadlineMs <= now`) to succeed immediately.
      if (prev === undefined) {
        let release!: () => void;
        const next = new Promise<void>((resolve) => {
          release = resolve;
        });
        queues.set(key, next);
        try {
          return await fn();
        } finally {
          release();
          if (queues.get(key) === next) queues.delete(key);
        }
      }

      if (options.deadlineMs !== undefined && performance.now() >= options.deadlineMs) {
        throw makeTimeoutError();
      }

      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      const chained = prev.then(() => next);
      queues.set(key, chained);

      const cleanupSlot = () => {
        release();
        if (queues.get(key) === chained) queues.delete(key);
      };

      try {
        await waitForPrev(
          prev,
          options.signal,
          options.deadlineMs,
          cancelMessage,
          makeTimeoutError,
        );
      } catch (waitError) {
        // Never release our slot before `prev` settles (preserves strict mutual exclusion),
        // then immediately pass the baton to the next waiter without executing `fn`.
        void prev.finally(cleanupSlot);
        throw waitError;
      }

      try {
        if (options.signal?.aborted) {
          throw makeCancelledError(cancelMessage, options.signal.reason);
        }
        if (options.deadlineMs !== undefined && performance.now() >= options.deadlineMs) {
          throw makeTimeoutError();
        }
        return await fn();
      } finally {
        cleanupSlot();
      }
    },
  };
}

function waitForPrev(
  prev: Promise<unknown>,
  signal: AbortSignal | undefined,
  deadlineMs: number | undefined,
  cancelMessage: string,
  makeTimeoutError: () => Error,
): Promise<void> {
  if (!signal && deadlineMs === undefined) {
    return prev.then(() => undefined);
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeCancelledError(cancelMessage, signal?.reason));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (deadlineMs !== undefined) {
      const remaining = deadlineMs - performance.now();
      if (remaining <= 0) {
        settled = true;
        cleanup();
        reject(makeTimeoutError());
        return;
      }
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(makeTimeoutError());
      }, remaining);
    }

    prev.then(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
    );
  });
}

interface SingleflightEntry<T> {
  promise: Promise<T>;
  readonly controller: AbortController;
  waiters: number;
}

interface SingleflightGroup<T> {
  run(key: string, fn: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/**
 * Refcounted, abort-isolated singleflight deduplicator:
 * - Concurrent callers for the same `key` share one upstream `fn(controller.signal)`.
 * - Aborting one caller rejects only that caller; upstream aborts ONLY when all waiters abort.
 * - Entry identity guard in `.finally()` guarantees an aborted call never evicts its replacement.
 */
export function createSingleflight<T>(cancelMessage: string): SingleflightGroup<T> {
  const inflight = new Map<string, SingleflightEntry<T>>();

  return {
    run(key: string, fn: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) {
        return Promise.reject(makeCancelledError(cancelMessage, signal.reason));
      }

      let shared = inflight.get(key);
      if (shared?.controller.signal.aborted) {
        inflight.delete(key);
        shared = undefined;
      }

      if (!shared) {
        const controller = new AbortController();
        const entry: SingleflightEntry<T> = {
          promise: null as unknown as Promise<T>,
          controller,
          waiters: 0,
        };
        const promise = Promise.resolve()
          .then(() => fn(controller.signal))
          .finally(() => {
            if (inflight.get(key) === entry) {
              inflight.delete(key);
            }
          });
        // Prevent unhandled rejection if the solo/last waiter aborts before upstream settles.
        promise.catch(() => {});
        entry.promise = promise;
        inflight.set(key, entry);
        shared = entry;
      }

      const entry = shared;
      entry.waiters++;

      if (!signal) {
        return entry.promise.finally(() => {
          entry.waiters--;
        });
      }

      return new Promise<T>((resolve, reject) => {
        let done = false;
        const onAbort = () => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", onAbort);
          entry.waiters--;
          if (entry.waiters <= 0) {
            if (inflight.get(key) === entry) {
              inflight.delete(key);
            }
            entry.controller.abort();
          }
          reject(makeCancelledError(cancelMessage, signal.reason));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.promise.then(
          (val) => {
            if (!done) {
              done = true;
              signal.removeEventListener("abort", onAbort);
              entry.waiters--;
              resolve(val);
            }
          },
          (err) => {
            if (!done) {
              done = true;
              signal.removeEventListener("abort", onAbort);
              entry.waiters--;
              reject(err);
            }
          },
        );
      });
    },
  };
}
