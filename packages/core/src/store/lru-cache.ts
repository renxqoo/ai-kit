import type { KeyValueStore } from "./types.js";

/**
 * Bounded in-memory LRU cache conforming to KeyValueStore (ideal for multi-tenant Remote MCP).
 * Values are frozen on write so hot-path reads return zero-copy references without deep cloning.
 */
export function createLruCacheStore(maxEntries = 500): KeyValueStore & { clear(): Promise<void> } {
  const limit = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : 0;
  const entries = new Map<string, unknown>();

  return {
    async get<T>(key: string): Promise<T | null> {
      if (limit === 0 || !entries.has(key)) return null;
      const value = entries.get(key) as T;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    async set<T>(key: string, value: T): Promise<void> {
      if (limit === 0) return;
      if (entries.has(key)) entries.delete(key);
      else if (entries.size >= limit) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, deepFreeze(structuredClone(value)));
    },
    async delete(key: string): Promise<void> {
      entries.delete(key);
    },
    async clear(): Promise<void> {
      entries.clear();
    },
  };
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const entry of Object.values(value as Record<string, unknown>)) {
    deepFreeze(entry);
  }
  return value;
}
