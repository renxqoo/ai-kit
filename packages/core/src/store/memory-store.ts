import { createKeyedMutex } from "./concurrency.js";
import { runTransaction } from "./transaction.js";
import type { StoreTransaction, TransactionalStore } from "./types.js";

/** In-memory transactional store with abort-aware per-key async mutex (tests & stateless runtimes). */
export function createMemoryStore(initial?: Record<string, unknown>): TransactionalStore {
  const data = new Map<string, unknown>();
  for (const [k, v] of Object.entries(initial ?? {})) {
    data.set(k, structuredClone(v));
  }

  const mutex = createKeyedMutex();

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
      txOpts?: { signal?: AbortSignal },
    ): Promise<TResult> {
      return mutex.run(
        key,
        () =>
          runTransaction(
            operation,
            () => (data.get(key) as TDoc | undefined) ?? null,
            (value) => {
              if (value === null) data.delete(key);
              else data.set(key, value);
            },
          ),
        { signal: txOpts?.signal, cancelMessage: "Store transaction cancelled" },
      );
    },
  };

  return store;
}
