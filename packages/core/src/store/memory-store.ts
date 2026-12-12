import { InternalError } from "../errors/index.js";
import type { StoreTransaction, TransactionalStore } from "./types.js";

/** In-memory transactional store with per-key async mutex (tests & stateless runtimes). */
export function createMemoryStore(initial?: Record<string, unknown>): TransactionalStore {
  const data = new Map<string, unknown>();
  for (const [k, v] of Object.entries(initial ?? {})) {
    data.set(k, structuredClone(v));
  }

  const queues = new Map<string, Promise<unknown>>();
  const withMutex = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    queues.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (queues.get(key) === chained) queues.delete(key);
    }
  };

  const store: TransactionalStore = {
    async get<T>(key: string) {
      const value = data.get(key);
      return value === undefined ? null : (structuredClone(value) as T);
    },
    async set<T>(key: string, value: T) {
      await store.transact<void, T>(key, (tx) => tx.write(value));
    },
    async delete(key: string) {
      await store.transact(key, (tx) => tx.clear());
    },
    async clear() {
      data.clear();
    },
    async transact<TResult, TDoc = Record<string, unknown>>(
      key: string,
      operation: (tx: StoreTransaction<TDoc>) => Promise<TResult> | TResult,
    ): Promise<TResult> {
      return withMutex(key, async () => {
        let current: TDoc | null | undefined;
        let dirty = false;
        let active = true;

        const assertActive = () => {
          if (!active) {
            throw new InternalError({
              subtype: "transaction_closed",
              message: "Store transaction is already closed",
            });
          }
        };

        try {
          const result = await operation({
            read() {
              assertActive();
              if (current === undefined) {
                const raw = data.get(key);
                current = raw === undefined ? null : (structuredClone(raw) as TDoc);
              }
              return current === null ? null : structuredClone(current);
            },
            write(value) {
              assertActive();
              current = structuredClone(value);
              dirty = true;
            },
            clear() {
              assertActive();
              current = null;
              dirty = true;
            },
          });

          if (dirty) {
            if (current === null || current === undefined) data.delete(key);
            else data.set(key, structuredClone(current));
          }
          return result;
        } finally {
          active = false;
        }
      });
    },
  };

  return store;
}
