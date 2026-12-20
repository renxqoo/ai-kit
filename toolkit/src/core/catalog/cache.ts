import { createHash, randomUUID } from "node:crypto";
import { createSingleflight } from "../store/concurrency.js";
import { createLruCacheStore } from "../store/lru-cache.js";
import type { KeyValueStore } from "../store/types.js";
import type { AuthIdentity } from "../tool/types.js";
import type { CatalogSnapshot } from "./types.js";

interface Entry {
  revision: string;
  snapshot: CatalogSnapshot;
}

function digest(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/**
 * Each read captures a revision for the gateway, subject and exact scope set.
 * Invalidation replaces one component, never a read-modify-write counter. A late
 * writer can cause a miss but its old revision cannot become a valid cache hit.
 */
export function createCatalogCache(
  base: string,
  path: string,
  shared: KeyValueStore | undefined,
  limit: number,
) {
  const store = shared ?? createLruCacheStore(256);
  const markers = store.revisions ?? store;
  // Earlier snapshots may have silently normalized invalid write policies to reads.
  const gateway = "catalog:v3:" + digest(base, path);
  const initializing = createSingleflight<void>("Catalog cache initialization cancelled");

  // The local clock fences outstanding reads synchronously, even before a shared
  // invalidation reaches storage. Compaction advances the floor past every old stamp.
  const stamps = new Map<string, number>();
  let clock = 0;
  let floor = 0;

  function generation(subject: string, key: string) {
    return Math.max(floor, stamps.get(subject) ?? 0, stamps.get(key) ?? 0);
  }

  function keys(auth: AuthIdentity | null) {
    const id = auth?.subject ?? null;
    const scopes = [...new Set(auth?.scopes)].sort();
    return {
      subject: "catalog:subject:" + digest(gateway, id),
      key: "catalog:scopes:" + digest(gateway, id, scopes),
    };
  }

  async function marker(key: string): Promise<string> {
    const value = await markers.get<string>(key);
    if (typeof value === "string") return value;
    // Missing markers (including LRU evictions) must never reset to a shared
    // "zero" revision which could accidentally revalidate an old snapshot.
    await initializing.run(key, async () => {
      const existing = await markers.get<string>(key);
      if (typeof existing !== "string") await markers.set(key, randomUUID());
    });
    // A waiter can join an older write whose value has since been invalidated
    // and evicted. Trust only storage. A second eviction makes this read uncacheable.
    const current = await markers.get<string>(key);
    return typeof current === "string" ? current : randomUUID();
  }

  async function read(auth: AuthIdentity | null) {
    const { subject, key } = keys(auth);
    const before = generation(subject, key);
    const entryKey = "snapshot:" + key;
    const [entry, revisions] = await Promise.all([
      store.get<Entry>(entryKey),
      Promise.all([marker(gateway), marker(subject), marker(key)]),
    ]);
    const revision = revisions.join(":");
    const stamp = generation(subject, key);
    const snapshot = before === stamp && entry?.revision === revision ? entry.snapshot : null;

    async function current() {
      const now = await Promise.all([gateway, subject, key].map((k) => markers.get<string>(k)));
      return now.join(":") === revision && stamp === generation(subject, key);
    }

    return {
      key: [key, stamp, revision, digest(auth?.token ?? null)].join(":"),
      snapshot,
      current,
      async save(snapshot: CatalogSnapshot) {
        if (await current()) {
          await store.set<Entry>(entryKey, { revision, snapshot });
        }
      },
    };
  }

  async function invalidate(auth?: AuthIdentity | null) {
    const { subject, key } = keys(auth ?? null);
    const target = auth === undefined ? gateway : auth && !auth.scopes?.length ? subject : key;
    clock++;
    if (target === gateway || (!stamps.has(target) && stamps.size >= limit)) {
      floor = clock;
      stamps.clear();
    } else {
      stamps.set(target, clock);
    }
    await markers.set(target, randomUUID());
  }

  return { read, invalidate };
}
