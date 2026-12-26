import { join, resolve } from "node:path";
import { InternalError } from "../errors/index.js";
import { expandHomeDir } from "./file-store.js";
import { storeKeyDigest } from "./key-digest.js";
import { withSqliteLock } from "./sqlite-lock.js";
import { encodeStoreDocument, runTransaction } from "./transaction.js";
import type { StoreTransaction, TransactionalStore } from "./types.js";

type Entry = { service: string; name: string };
export interface KeychainBackend {
  get(entry: Entry): Promise<string | null>;
  set(entry: Entry & { value: string }): Promise<unknown>;
  delete(entry: Entry): Promise<unknown>;
}

/** Only coordination locks live on disk. Never fall back to cleartext storage. */
export function createKeychainStore(options: {
  dir: string;
  backend?: KeychainBackend;
}): TransactionalStore {
  const dir = resolve(expandHomeDir(options.dir));
  const service = "ai-kit." + storeKeyDigest(dir);
  function backend() {
    const provider = options.backend ?? (typeof Bun !== "undefined" ? Bun.secrets : undefined);
    if (!provider)
      throw new InternalError({
        subtype: "keychain_unavailable",
        message: "System keychain requires Bun.secrets or a supplied keychain backend",
      });
    return provider;
  }
  const entry = (key: string) => ({ service, name: storeKeyDigest(key) });
  async function get<T>(key: string): Promise<T | null> {
    const raw = await backend().get(entry(key));
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new InternalError({ subtype: "corrupted_store", message: "Invalid keychain record" });
    }
  }
  const store: TransactionalStore = {
    get,
    async set<T>(key: string, value: T) {
      await store.transact<void, T>(key, (tx) => tx.write(value));
    },
    async delete(key) {
      await store.transact(key, (tx) => tx.clear());
    },
    transact<R, T>(
      key: string,
      operation: (tx: StoreTransaction<T>) => Promise<R> | R,
      opts?: { signal?: AbortSignal },
    ) {
      return withSqliteLock(
        join(dir, "locks"),
        key,
        async () => {
          const current = await get<T>(key);
          return runTransaction(
            operation,
            () => current,
            async (value) => {
              if (value === null) {
                await backend().delete(entry(key));
              } else await backend().set({ ...entry(key), value: encodeStoreDocument(value) });
            },
          );
        },
        opts,
      );
    },
  };
  return store;
}
