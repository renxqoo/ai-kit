import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { InternalError, NetworkError } from "../errors/index.js";

export interface SqliteLockOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

const intraProcessQueues = new Map<string, Promise<unknown>>();

async function withIntraProcessMutex<T>(lockId: string, fn: () => Promise<T>): Promise<T> {
  const prev = intraProcessQueues.get(lockId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  intraProcessQueues.set(lockId, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (intraProcessQueues.get(lockId) === chained) intraProcessQueues.delete(lockId);
  }
}

/**
 * Cross-process exclusive lock backed by Bun's built-in `bun:sqlite` plus an intra-process mutex.
 * The OS automatically releases the lock if the owning process exits or is killed.
 */
export async function withSqliteLock<T>(
  dir: string,
  key: string,
  operation: () => Promise<T> | T,
  options: SqliteLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 35_000;
  const pollIntervalMs = options.pollIntervalMs ?? 20;
  const signal = options.signal;

  if (signal?.aborted) {
    throw new NetworkError({
      subtype: "cancelled",
      message: "Lock acquisition cancelled",
      retryable: false,
      cause: signal.reason,
    });
  }

  const digest = createHash("sha256").update(key).digest("hex").slice(0, 32);
  const lockPath = join(dir, `.lock-${digest}.sqlite`);

  return withIntraProcessMutex(lockPath, async () => {
    if (signal?.aborted) {
      throw new NetworkError({
        subtype: "cancelled",
        message: "Lock acquisition cancelled",
        retryable: false,
        cause: signal.reason,
      });
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Non-POSIX filesystems ignore chmod.
    }

    const db = new Database(lockPath, { create: true });
    let acquired = false;

    try {
      try {
        chmodSync(lockPath, 0o600);
      } catch {
        // Non-POSIX ignore.
      }
      db.run("PRAGMA busy_timeout = 0");

      const deadline = performance.now() + timeoutMs;
      while (true) {
        if (signal?.aborted) {
          throw new NetworkError({
            subtype: "cancelled",
            message: "Lock acquisition cancelled",
            retryable: false,
            cause: signal.reason,
          });
        }
        if (tryBeginImmediate(db)) break;
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          throw new InternalError({
            subtype: "lock_timeout",
            retryable: true,
            message: `Could not acquire local lock "${key}" within ${timeoutMs}ms`,
          });
        }
        await sleepAbortable(Math.min(pollIntervalMs, remaining), signal);
      }
      acquired = true;
      return await operation();
    } finally {
      if (acquired) {
        try {
          db.run("ROLLBACK");
        } catch {
          // Ignore if already rolled back.
        }
      }
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  });
}

function tryBeginImmediate(db: Database): boolean {
  try {
    db.run("BEGIN IMMEDIATE");
    return true;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    const errno = (error as { errno?: number } | null)?.errno;
    if (
      code === "SQLITE_BUSY" ||
      code === "SQLITE_LOCKED" ||
      (typeof errno === "number" && ((errno & 0xff) === 5 || (errno & 0xff) === 6))
    ) {
      return false;
    }
    throw error;
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return Bun.sleep(ms);
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
