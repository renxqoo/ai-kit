export interface StoreTransaction<T = Record<string, unknown>> {
  read(): T | null;
  write(value: T): void;
  clear(): void;
}

export interface KeyValueStore {
  get<T = Record<string, unknown>>(key: string): Promise<T | null>;
  set<T = Record<string, unknown>>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  clear?(): Promise<void>;
}

export interface TransactionalStore extends KeyValueStore {
  transact<TResult, TDoc = Record<string, unknown>>(
    key: string,
    operation: (tx: StoreTransaction<TDoc>) => Promise<TResult> | TResult,
    options?: { signal?: AbortSignal },
  ): Promise<TResult>;
}
