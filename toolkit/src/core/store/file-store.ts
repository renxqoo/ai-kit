import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { InternalError } from "../errors/index.js";
import { storeKeyDigest } from "./key-digest.js";
import { withSqliteLock } from "./sqlite-lock.js";
import { encodeStoreDocument, runTransaction } from "./transaction.js";
import type { StoreTransaction, TransactionalStore } from "./types.js";

export interface FileStoreOptions {
  /** Base state directory (supports leading `~/`). */
  dir: string;
  lockTimeoutMs?: number;
}

export function expandHomeDir(dir: string): string {
  if (dir === "~") return homedir();
  if (dir.startsWith("~/") || dir.startsWith("~\\")) return join(homedir(), dir.slice(2));
  return dir;
}

/**
 * Atomic, 0600-permission JSON document store with cross-process SQLite locking.
 * Exposed via `@myriosx/toolkit/core/store-local` — never imported by Remote HTTP MCP.
 */
export function createFileStore(options: FileStoreOptions): TransactionalStore {
  const rootDir = resolve(expandHomeDir(options.dir));
  const dataDir = join(rootDir, "data");
  const locksDir = join(rootDir, "locks");
  let dirsReady = false;

  const ensureDirs = () => {
    if (dirsReady) return;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(rootDir, 0o700);
      chmodSync(dataDir, 0o700);
    } catch {
      // Non-POSIX ignore.
    }
    dirsReady = true;
  };

  const filePathFor = (key: string): string => {
    const safe = key.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
    const hash = storeKeyDigest(key).slice(0, 16);
    return join(dataDir, `${safe || "entry"}-${hash}.json`);
  };

  const readDoc = <T>(path: string): T | null => {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new InternalError({
        subtype: "store_read_failed",
        message: `Failed to read local state file: ${path}`,
        cause: error,
      });
    }
    try {
      return JSON.parse(raw) as T;
    } catch (cause) {
      throw new InternalError({
        subtype: "corrupted_store",
        message: `Local state file is corrupted: ${path}`,
        cause,
      });
    }
  };

  const writeDocAtomic = (path: string, value: unknown): void => {
    ensureDirs();
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const body = `${encodeStoreDocument(value, 2)}\n`;
    try {
      try {
        writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          dirsReady = false;
          ensureDirs();
          writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
        } else {
          throw err;
        }
      }
      renameSync(tmp, path);
    } catch (cause) {
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore cleanup errors.
      }
      throw new InternalError({
        subtype: "store_write_failed",
        message: `Failed to persist local state: ${path}`,
        cause,
      });
    }
  };

  const removeDoc = (path: string): void => {
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new InternalError({
          subtype: "store_delete_failed",
          message: `Failed to delete local state: ${path}`,
          cause: error,
        });
      }
    }
  };

  const store: TransactionalStore = {
    async get<T>(key: string) {
      return readDoc<T>(filePathFor(key));
    },
    async set<T>(key: string, value: T) {
      await store.transact<void, T>(key, (tx) => tx.write(value));
    },
    async delete(key: string) {
      await store.transact(key, (tx) => tx.clear());
    },
    async clear() {
      let entries: string[];
      try {
        entries = readdirSync(dataDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      for (const file of entries) {
        if (file.endsWith(".json")) removeDoc(join(dataDir, file));
      }
    },
    async transact<TResult, TDoc = Record<string, unknown>>(
      key: string,
      operation: (tx: StoreTransaction<TDoc>) => Promise<TResult> | TResult,
      txOpts?: { signal?: AbortSignal },
    ): Promise<TResult> {
      ensureDirs();
      return withSqliteLock(
        locksDir,
        key,
        () => {
          const path = filePathFor(key);
          return runTransaction(
            operation,
            () => readDoc<TDoc>(path),
            (value) => {
              if (value === null) removeDoc(path);
              else writeDocAtomic(path, value);
            },
          );
        },
        { timeoutMs: options.lockTimeoutMs, signal: txOpts?.signal },
      );
    },
  };

  return store;
}
