import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLruCacheStore,
  createMemoryStore,
  type StoreTransaction,
} from "../../store/index.js";
import {
  createFileStore,
  createKeychainStore,
  type KeychainBackend,
  withSqliteLock,
} from "../../store/local.js";
import { forAll } from "../pbt.js";

type Doc = { items: number[] } | undefined | null | false | 0 | "";

async function inTempDir(operation: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "ai-kit-store-"));
  try {
    await operation(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Store properties", () => {
  it("distinct UTF-16 keys survive reopening, deletion and independent lock acquisition", async () => {
    await inTempDir(async (dir) => {
      const writer = createFileStore({ dir });
      for (const prefix of ["", "job-", "x".repeat(48)]) {
        const keys = ["\ud800", "\udbff", "\udc00", "\udfff", "\ufffd", "💡"].map(
          (suffix) => prefix + suffix,
        );
        const expected = new Map(keys.map((key, i) => [key, i]));
        for (const [key, value] of expected) await writer.set(key, value);
        const reader = createFileStore({ dir });
        for (const [key, value] of expected) expect(await reader.get<number>(key)).toBe(value);
        // Existing well-formed keys must keep their pre-upgrade document and lock paths.
        for (const key of keys.filter((key) => key.isWellFormed())) {
          const legacy = createHash("sha256").update(key).digest("hex");
          expect(
            readdirSync(join(dir, "data")).some((f) => f.endsWith(legacy.slice(0, 16) + ".json")),
          ).toBe(true);
          expect(readdirSync(join(dir, "locks"))).toContain(
            ".lock-" + legacy.slice(0, 32) + ".sqlite",
          );
        }
        await writer.transact(keys[0]!, () =>
          withSqliteLock(join(dir, "locks"), keys[4]!, () => {}, { timeoutMs: 0 }),
        );
        for (const key of keys) {
          await writer.delete(key);
          expected.delete(key);
          for (const other of keys)
            expect(await reader.get<number>(other)).toBe(expected.get(other) ?? null);
        }
      }
    });
  });

  for (const backend of ["memory", "file"] as const) {
    it(`${backend}: a synchronous transaction closes before detached microtasks run`, async () => {
      await inTempDir(async (dir) => {
        const store = backend === "file" ? createFileStore({ dir }) : createMemoryStore();
        const values: Doc[] = [undefined, false, 0, "", { items: [1] }];
        for (const late of ["read", "write", "clear"] as const) {
          for (const value of values) {
            let detached!: Promise<unknown>;
            await store.transact<void, Doc>("item", (tx) => {
              tx.write(value);
              detached = Promise.resolve().then(() => {
                try {
                  if (late === "write") tx.write({ items: [2] });
                  else tx[late]();
                  return "open";
                } catch (error) {
                  return error;
                }
              });
            });
            expect(await detached).toMatchObject({ subtype: "transaction_closed" });
            expect(await store.get<Doc>("item")).toEqual(value ?? null);
          }
        }
      });
    });

    it(`${backend}: transaction reads observe staged writes without changing commit or rollback`, async () => {
      await inTempDir(async (dir) => {
        const store = backend === "file" ? createFileStore({ dir }) : createMemoryStore();
        await forAll({ runs: 32, seed: 0x51a7 }, async (rng, i) => {
          const before = { items: [i] };
          await store.set("doc", before);
          const rollback = rng.bool();
          let expected: Doc = before;
          let closed!: StoreTransaction<Doc>;
          const result = store.transact<void, Doc>("doc", async (tx) => {
            closed = tx;
            const steps = rng.int(1, 8);
            for (let n = 0; n < steps; n++) {
              const action = rng.pick(["clear", "write", "write", "read"] as const);
              if (action === "clear") {
                tx.clear();
                expected = null;
              } else if (action === "write") {
                const value = rng.pick<Doc>([undefined, null, 0, false, "", { items: [i, n] }]);
                expected = structuredClone(value ?? null);
                tx.write(value);
                if (value) value.items.push(-1);
              }
              const view = tx.read();
              expect(view).toEqual(expected);
              if (view) view.items.push(-2);
              expect(tx.read()).toEqual(expected);
              expect(await store.get("doc")).toEqual(before);
            }
            if (rollback) throw new Error("rollback");
          });
          if (rollback) await expect(result).rejects.toThrow("rollback");
          else await result;
          const reader = backend === "file" ? createFileStore({ dir }) : store;
          expect(await reader.get<Doc>("doc")).toEqual(rollback ? before : expected);
          expect(() => closed.read()).toThrow(/closed/);
          expect(() => closed.clear()).toThrow(/closed/);
          expect(() => closed.write(before)).toThrow(/closed/);
        });
      });
    });

    it(`${backend}: every cancellation subset of four queued writers preserves FIFO order`, async () => {
      await inTempDir(async (dir) => {
        const store = backend === "file" ? createFileStore({ dir }) : createMemoryStore();
        const ids = [0, 1, 2, 3];
        for (let mask = 0; mask < 1 << ids.length; mask++) {
          const gate = Promise.withResolvers<void>();
          const holder = store.transact<void, number[]>("queue", async (tx) => {
            await gate.promise;
            tx.write([]);
          });
          const entered: number[] = [];
          const waiters = ids.map((id) => {
            const controller = new AbortController();
            const pending = store.transact<void, number[]>(
              "queue",
              (tx) => {
                entered.push(id);
                tx.write([...tx.read()!, id]);
              },
              { signal: controller.signal },
            );
            if (!(mask & (1 << id))) return pending;
            controller.abort();
            return expect(pending).rejects.toMatchObject({ subtype: "cancelled" });
          });
          gate.resolve();
          await Promise.all([holder, ...waiters]);
          const expected = ids.filter((id) => !(mask & (1 << id)));
          expect(entered).toEqual(expected);
          expect(await store.get<number[]>("queue")).toEqual(expected);
        }
      });
    });
  }

  it("SQLite: a late poll cannot start a transaction at or past the deadline", async () => {
    await inTempDir(async (dir) => {
      await withSqliteLock(dir, "doc", () => {});
      const db = new Database(
        join(
          dir,
          readdirSync(dir).find((f) => f.endsWith(".sqlite"))!,
        ),
      );
      const clock = spyOn(performance, "now");
      try {
        for (const elapsed of [9, 10, 11]) {
          db.run("BEGIN IMMEDIATE");
          clock.mockReturnValue(0);
          let ran = false;
          const pending = withSqliteLock(
            dir,
            "doc",
            () => {
              ran = true;
            },
            {
              timeoutMs: 10,
              pollIntervalMs: 1,
            },
          );
          clock.mockReturnValue(elapsed);
          db.run("ROLLBACK");
          if (elapsed < 10) await pending;
          else await expect(pending).rejects.toMatchObject({ subtype: "lock_timeout" });
          expect(ran).toBe(elapsed < 10);
        }
      } finally {
        clock.mockRestore();
        db.close();
      }
    });
  });

  it("LRU: a missing value takes no capacity and failed writes never evict good entries", async () => {
    await forAll({ runs: 24, seed: 0x1a2 }, async (rng) => {
      const keys = Array.from({ length: rng.int(1, 6) }, (_, i) => String(i));
      const cache = createLruCacheStore(keys.length);
      for (const key of keys) await cache.set(key, key);
      await cache.set("absent", rng.bool() ? null : undefined);
      for (const key of keys) expect(await cache.get<string>(key)).toBe(key);
      for (const target of [rng.pick(keys), "new"]) {
        await expect(cache.set(target, { fn() {} })).rejects.toThrow();
        for (const key of keys) expect(await cache.get<string>(key)).toBe(key);
      }
    });
  });

  it("LRU: mutable built-ins cannot change the cached snapshot, plain records stay zero-copy", async () => {
    await forAll({ runs: 12, seed: 0x1a3 }, async (rng) => {
      const cache = createLruCacheStore(2);
      const n = rng.int(1, 10_000);
      const doc = { date: new Date(n), index: new Map([["n", n]]) };
      await cache.set("doc", doc);
      const view = (await cache.get<typeof doc>("doc"))!;
      view.date.setTime(0);
      view.index.clear();
      expect(await cache.get<typeof doc>("doc")).toEqual(doc);
      const plain = { items: [n] };
      await cache.set("plain", plain);
      plain.items.push(0);
      const snapshot = (await cache.get<typeof plain>("plain"))!;
      expect(snapshot.items).toEqual([n]);
      expect(Object.isFrozen(snapshot.items)).toBe(true);
      expect(await cache.get("plain")).toBe(snapshot);
    });
  });
});

it("keychain transactions coordinate processes, isolate directories and never fall back to files", async () => {
  await inTempDir(async (dir) => {
    const records = new Map<string, string>();
    let denied = false;
    const backend: KeychainBackend = {
      async get({ service, name }) {
        return records.get(service + "/" + name) ?? null;
      },
      async set({ service, name, value }) {
        if (denied) throw new Error("Keychain locked");
        await Promise.resolve();
        records.set(service + "/" + name, value);
      },
      async delete({ service, name }) {
        records.delete(service + "/" + name);
      },
    };
    const a = createKeychainStore({ dir, backend });
    const b = createKeychainStore({ dir, backend });
    const other = createKeychainStore({ dir: join(dir, "separate"), backend });
    await a.set("account", { secret: "private", counter: 0 });
    expect(await other.get("account")).toBeNull();
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        (i % 2 ? a : b).transact<void, { counter: number; secret: string }>(
          "account",
          async (tx) => {
            const value = tx.read()!;
            await Promise.resolve();
            tx.write({ ...value, counter: value.counter + 1 });
          },
        ),
      ),
    );
    expect(await b.get("account")).toEqual({ secret: "private", counter: 12 });
    denied = true;
    await expect(a.set("account", "override")).rejects.toThrow("Keychain locked");
    expect(await b.get("account")).toEqual({ secret: "private", counter: 12 });
    expect(readdirSync(dir)).toEqual(["locks"]);
    expect([...records.keys()].join("")).not.toContain("account");
    await b.delete("account");
    expect(await a.get("account")).toBeNull();
    expect(records.size).toBe(0);
  });
});

for (const backend of ["file", "keychain"]) {
  it(
    backend + " preserves committed data when a numeric value cannot be represented by JSON",
    async () => {
      await inTempDir(async (dir) => {
        let value: string | null = null;
        const stub: KeychainBackend = {
          async get() {
            return value;
          },
          async set(entry) {
            value = entry.value;
          },
          async delete() {
            value = null;
          },
        };
        const open = () =>
          backend === "file"
            ? createFileStore({ dir })
            : createKeychainStore({ dir, backend: stub });
        const store = open();
        await store.set("item", { amount: 3 });
        for (const number of [NaN, Infinity, -Infinity, 42n]) {
          for (const invalid of [number, { nested: [number] }]) {
            await expect(store.set("item", invalid)).rejects.toMatchObject({
              subtype: "store_write_failed",
            });
            expect(await open().get("item")).toEqual({ amount: 3 });
          }
        }
        const cycle: unknown[] = [];
        cycle.push(cycle);
        await expect(store.set("item", cycle)).rejects.toMatchObject({
          subtype: "store_write_failed",
        });
        expect(await open().get("item")).toEqual({ amount: 3 });
        for (const valid of [0, false, "", Number.MAX_VALUE, Number.MIN_VALUE]) {
          await store.set("item", valid);
          expect(await open().get<typeof valid>("item")).toBe(valid);
        }
      });
    },
  );
}

it("file store recovers after directory removal and cleans up unsuccessful replacement files", async () => {
  await inTempDir(async (dir) => {
    const store = createFileStore({ dir });
    const data = join(dir, "data");
    await store.clear!();
    for (const key of ["jobs", "balances"]) {
      await store.set(key, 1);
      rmSync(data, { recursive: true });
      await store.set(key, 2);
      expect(await store.get<number>(key)).toBe(2);
      const name = readdirSync(data)[0]!;
      const path = join(data, name);
      writeFileSync(path, "{");
      await expect(store.get(key)).rejects.toMatchObject({ subtype: "corrupted_store" });
      rmSync(path);
      mkdirSync(path);
      await expect(store.set(key, 3)).rejects.toMatchObject({ subtype: "store_write_failed" });
      expect(readdirSync(data)).toEqual([name]);
      await expect(store.delete(key)).rejects.toMatchObject({ subtype: "store_delete_failed" });
      rmSync(path, { recursive: true });
      await store.set(key, 4);
      expect(await store.get<number>(key)).toBe(4);
      await store.clear!();
      expect(await store.get(key)).toBeNull();
    }
  });
});
