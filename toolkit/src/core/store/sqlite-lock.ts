import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { InternalError } from "../errors/index.js";
import { createKeyedMutex, makeCancelledError, sleepAbortable } from "./concurrency.js";
import { storeKeyDigest } from "./key-digest.js";

export interface SqliteLockOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

const intraProcessMutex = createKeyedMutex();

/**
 * Cross-process exclusive lock backed by the runtime's built-in SQLite plus an abort/deadline-aware
 * intra-process mutex. The OS automatically releases the lock if the owning process exits or is killed.
 */
export async function withSqliteLock<T>(
  dir: string,
  key: string,
  operation: () => Promise<T> | T,
  options: SqliteLockOptions = {},
): Promise<T> {
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
      ? Math.max(0, options.timeoutMs)
      : 35_000;
  const pollIntervalMs =
    typeof options.pollIntervalMs === "number" && Number.isFinite(options.pollIntervalMs)
      ? Math.max(1, options.pollIntervalMs)
      : 20;
  const signal = options.signal;

  if (signal?.aborted) {
    throw makeCancelledError("Lock acquisition cancelled", signal.reason);
  }

  const deadline = performance.now() + timeoutMs;
  const makeTimeoutError = () =>
    new InternalError({
      subtype: "lock_timeout",
      retryable: true,
      message: `Could not acquire local lock "${key}" within ${timeoutMs}ms`,
    });

  const digest = storeKeyDigest(key).slice(0, 32);
  const lockPath = join(dir, `.lock-${digest}.sqlite`);

  return intraProcessMutex.run(
    lockPath,
    async () => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Non-POSIX filesystems ignore chmod.
      }

      const db =
        typeof Bun === "undefined"
          ? openNodeLock(lockPath)
          : new (await import("bun:sqlite")).Database(lockPath, { create: true });
      let acquired = false;

      try {
        try {
          chmodSync(lockPath, 0o600);
        } catch {
          // Non-POSIX ignore.
        }
        db.exec("PRAGMA busy_timeout = 0");

        while (true) {
          if (signal?.aborted) {
            throw makeCancelledError("Lock acquisition cancelled", signal.reason);
          }
          // A delayed poll can resume after the deadline even if SQLite is now idle.
          // A zero timeout still gets exactly one immediate try.
          if (timeoutMs > 0 && performance.now() >= deadline) throw makeTimeoutError();
          if (tryBeginImmediate(db)) break;
          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            throw makeTimeoutError();
          }
          await sleepAbortable(
            Math.min(pollIntervalMs, remaining),
            signal,
            "Lock acquisition cancelled",
          );
        }
        acquired = true;
        return await operation();
      } finally {
        if (acquired) {
          try {
            db.exec("ROLLBACK");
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
    },
    {
      signal,
      deadlineMs: deadline,
      cancelMessage: "Lock acquisition cancelled",
      onTimeout: makeTimeoutError,
    },
  );
}

function openNodeLock(path: string) {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!sqlite)
    throw new InternalError({
      subtype: "sqlite_required",
      message: "Local sessions require Bun or Node.js with built-in SQLite",
    });
  return new sqlite.DatabaseSync(path);
}

function tryBeginImmediate(db: { exec(sql: string): unknown }): boolean {
  try {
    db.exec("BEGIN IMMEDIATE");
    return true;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    const detail = error as { errno?: number; errcode?: number } | null;
    const errno = detail?.errno ?? detail?.errcode;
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
