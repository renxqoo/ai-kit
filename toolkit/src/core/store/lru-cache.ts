import type { KeyValueStore } from "./types.js";

/**
 * Bounded in-memory LRU cache conforming to KeyValueStore (ideal for multi-tenant Remote MCP).
 * Plain records and arrays are frozen on write for zero-copy reads. Values containing
 * built-ins such as Date and Map need a copy because Object.freeze cannot freeze their contents.
 */
export function createLruCacheStore(maxEntries = 500): KeyValueStore & { clear(): Promise<void> } {
  const limit = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : 0;
  const data = boundedStore(limit);
  const revisions = boundedStore(Math.max(3, 3 * limit));
  return {
    ...data,
    revisions,
    async clear() {
      await Promise.all([data.clear(), revisions.clear()]);
    },
  };
}

function boundedStore(limit: number) {
  const entries = new Map<string, { value: unknown; shareable: boolean }>();

  return {
    async get<T>(key: string): Promise<T | null> {
      const entry = entries.get(key);
      if (!entry) return null;
      entries.delete(key);
      entries.set(key, entry);
      return (entry.shareable ? entry.value : structuredClone(entry.value)) as T;
    },
    async set<T>(key: string, value: T): Promise<void> {
      if (limit === 0) return;
      if (value == null) {
        entries.delete(key);
        return;
      }
      const snapshot = structuredClone(value);
      const shareable = freezePlainData(snapshot);
      if (entries.has(key)) entries.delete(key);
      else if (entries.size >= limit) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, { value: snapshot, shareable });
    },
    async delete(key: string): Promise<void> {
      entries.delete(key);
    },
    async clear(): Promise<void> {
      entries.clear();
    },
  };
}

function freezePlainData(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return false;
  if (Object.isFrozen(value)) return true; // Already visited in this clone.
  Object.freeze(value);
  return Object.values(value).every(freezePlainData);
}
