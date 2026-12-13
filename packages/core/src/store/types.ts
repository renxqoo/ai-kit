export interface StoreTransaction<T = Record<string, unknown>> {
  read(): T | null;
  /** Stage a replacement. Top-level null and undefined have the same effect as clear(). */
  write(value: T): void;
  clear(): void;
}

export interface KeyValueStore {
  /** Optional side store so revision markers do not consume bounded data slots. */
  readonly revisions?: KeyValueStore;
  get<T = Record<string, unknown>>(key: string): Promise<T | null>;
  /** Store a value, or delete the key for top-level null or undefined. */
  set<T = Record<string, unknown>>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  clear?(): Promise<void>;
}

export interface TransactionalStore extends KeyValueStore {
  /** The transaction is valid only during the callback. Await all asynchronous work that uses it. */
  transact<TResult, TDoc = Record<string, unknown>>(
    key: string,
    operation: (tx: StoreTransaction<TDoc>) => Promise<TResult> | TResult,
    options?: { signal?: AbortSignal },
  ): Promise<TResult>;
}
