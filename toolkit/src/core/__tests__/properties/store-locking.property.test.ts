import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";
import { createLruCacheStore, createMemoryStore } from "../../index.js";
import { withSqliteLock } from "../../store/sqlite-lock.js";
import { forAll } from "../pbt.js";

it("P5 (B3): LRU capacity and recency follow the reference model", async () => {
  // LRU strict capacity + recency order verified against reference LRU model for cap in [0..6]
  await forAll({ runs: 50, seed: 505 }, async (rng) => {
    const cap = rng.int(0, 6);
    const lru = createLruCacheStore(cap);
    const refOrder: string[] = []; // oldest -> newest
    const refValues = new Map<string, number>();

    for (let i = 0; i < 30; i++) {
      const k = `k${rng.int(0, 8)}`;
      const op = rng.pick(["set", "get", "delete"] as const);
      if (op === "set") {
        await lru.set(k, { i });
        if (cap > 0) {
          const idx = refOrder.indexOf(k);
          if (idx >= 0) refOrder.splice(idx, 1);
          refOrder.push(k);
          refValues.set(k, i);
          while (refOrder.length > cap) {
            const evicted = refOrder.shift()!;
            refValues.delete(evicted);
          }
        }
      } else if (op === "get") {
        const got = await lru.get<{ i: number }>(k);
        const expected = refValues.get(k);
        if (expected === undefined) {
          expect(got).toBeNull();
        } else {
          expect(got).toEqual({ i: expected });
          const idx = refOrder.indexOf(k);
          if (idx >= 0) {
            refOrder.splice(idx, 1);
            refOrder.push(k);
          }
        }
      } else {
        await lru.delete(k);
        const idx = refOrder.indexOf(k);
        if (idx >= 0) refOrder.splice(idx, 1);
        refValues.delete(k);
      }
    }

    expect(refOrder.length).toBeLessThanOrEqual(cap);
    for (let idx = 0; idx <= 8; idx++) {
      const k = `k${idx}`;
      const got = await lru.get<{ i: number }>(k);
      const expected = refValues.get(k);
      expect(got).toEqual(expected === undefined ? null : { i: expected });
    }
  });
});

it("P5: a cancelled SQLite waiter cannot enter after release", async () => {
  const lockDir = mkdtempSync(join(tmpdir(), "ai-kit-lock-pbt-"));
  try {
    for (const count of [1, 2, 5]) {
      let waiterRan = false;
      const entered = Promise.withResolvers<void>();
      const waiterAc = new AbortController();
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((r) => {
        releaseHolder = r;
      });
      const holder = withSqliteLock(lockDir, "shared-key", async () => {
        entered.resolve();
        await holderReady;
        return "held";
      });
      await entered.promise;
      const waiters = Array.from({ length: count }, () =>
        withSqliteLock(
          lockDir,
          "shared-key",
          async () => {
            waiterRan = true;
            return "should-not-run";
          },
          { signal: waiterAc.signal },
        ),
      );
      const settled = Promise.allSettled(waiters);
      waiterAc.abort();
      releaseHolder();
      expect(await holder).toBe("held");
      for (const result of await settled) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") expect(String(result.reason)).toMatch(/cancelled/i);
      }
      expect(waiterRan).toBe(false);
    }
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
});

it("P12 (R5a): queued MemoryStore cancellations preserve FIFO and mutual exclusion", async () => {
  // R5a: MemoryStore pre-aborted & queued abort isolation + FIFO mutual exclusion
  await forAll({ runs: 20, seed: 1212 }, async (rng) => {
    const store = createMemoryStore({ counter: { n: 0 } });
    const preAc = new AbortController();
    preAc.abort("pre");
    let ranPre = false;
    await expect(
      store.transact(
        "counter",
        (tx) => {
          ranPre = true;
          tx.write({ n: 999 });
        },
        { signal: preAc.signal },
      ),
    ).rejects.toThrow(/cancelled/i);
    expect(ranPre).toBe(false);

    // Hold lock, queue N waiters, abort half of them promptly BEFORE releasing holder
    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((r) => {
      releaseHolder = r;
    });
    let activeCount = 0;
    let maxConcurrent = 0;
    const holder = store.transact("counter", async (tx) => {
      activeCount++;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      await holderGate;
      const cur = (tx.read() as { n: number }) ?? { n: 0 };
      tx.write({ n: cur.n + 1 });
      activeCount--;
    });

    const waiterCount = rng.int(3, 6);
    const controllers: AbortController[] = [];
    const shouldAbort: boolean[] = [];
    const waiterPromises: Array<Promise<void>> = [];

    for (let i = 0; i < waiterCount; i++) {
      const ac = new AbortController();
      const abortMe = rng.bool();
      controllers.push(ac);
      shouldAbort.push(abortMe);
      waiterPromises.push(
        store.transact(
          "counter",
          async (tx) => {
            activeCount++;
            maxConcurrent = Math.max(maxConcurrent, activeCount);
            const cur = (tx.read() as { n: number }) ?? { n: 0 };
            tx.write({ n: cur.n + 1 });
            activeCount--;
          },
          { signal: ac.signal },
        ),
      );
    }

    // Abort chosen waiters while holder is STILL holding the lock — they MUST reject immediately!
    for (let i = 0; i < waiterCount; i++) {
      if (shouldAbort[i]) {
        controllers[i]!.abort("cancel_waiter");
        await expect(waiterPromises[i]!).rejects.toThrow(/cancelled/i);
      }
    }

    releaseHolder();
    await holder;
    let expectedIncrements = 1;
    for (let i = 0; i < waiterCount; i++) {
      if (!shouldAbort[i]) {
        await waiterPromises[i]!;
        expectedIncrements++;
      }
    }
    expect(maxConcurrent).toBe(1);
    expect(await store.get("counter")).toEqual({ n: expectedIncrements });
  });
});

it("P12 (R5b/R5c): SQLite observes deadlines and serializes across processes", async () => {
  const lockDir = mkdtempSync(join(tmpdir(), "ai-kit-lock-p12-"));
  try {
    expect(await withSqliteLock(lockDir, "trylock-free", () => "immediate", { timeoutMs: 0 })).toBe(
      "immediate",
    );

    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((r) => {
      releaseHolder = r;
    });
    const entered = Promise.withResolvers<void>();
    const holder = withSqliteLock(lockDir, "k1", async () => {
      entered.resolve();
      await holderGate;
      return "held";
    });
    await entered.promise;

    // Contended `timeoutMs: 0` rejects immediately with lock_timeout
    await expect(
      withSqliteLock(lockDir, "k1", async () => "never", { timeoutMs: 0 }),
    ).rejects.toThrow(/acquire local lock/i);

    // Queued timeout fires well before holder releases
    for (const timeoutMs of [5, 25, 40]) {
      const t0 = performance.now();
      await expect(
        withSqliteLock(lockDir, "k1", async () => "never", { timeoutMs }),
      ).rejects.toThrow(/acquire local lock/i);
      expect(performance.now() - t0).toBeLessThan(150);
    }

    // Queued AbortSignal rejects immediately while holder is still active
    const ac = new AbortController();
    const abortWaiter = withSqliteLock(lockDir, "k1", async () => "never", {
      signal: ac.signal,
    });
    ac.abort("early");
    await expect(abortWaiter).rejects.toThrow(/cancelled/i);

    // Subsequent non-aborted waiter still proceeds once holder finishes
    const nextWaiter = withSqliteLock(lockDir, "k1", async () => "ok");
    releaseHolder();
    expect(await holder).toBe("held");
    expect(await nextWaiter).toBe("ok");

    // Across processes, the trace must be a permutation of complete enter/exit pairs.
    const sqliteLockPath = join(import.meta.dir, "../../store/sqlite-lock.ts");
    const worker = `
      import { appendFileSync } from "node:fs";
      import { withSqliteLock } from ${JSON.stringify(sqliteLockPath)};
      await withSqliteLock(process.env.LOCK_DIR!, "xproc-key", async () => {
        appendFileSync(process.env.LOG_FILE!, process.env.PROC_ID! + ":enter\\n");
        await Bun.sleep(40);
        appendFileSync(process.env.LOG_FILE!, process.env.PROC_ID! + ":exit\\n");
      });
    `;
    for (const count of [2, 3, 5]) {
      const logFile = join(lockDir, "xproc-" + count + ".log");
      const ids = Array.from({ length: count }, (_, i) => "P" + (i + 1));
      const exits = ids.map(
        (PROC_ID) =>
          Bun.spawn(["bun", "-e", worker], {
            env: { ...process.env, LOCK_DIR: lockDir, LOG_FILE: logFile, PROC_ID },
          }).exited,
      );
      expect(await Promise.all(exits)).toEqual(ids.map(() => 0));
      const events = (await Bun.file(logFile).text()).trim().split("\n");
      expect(events).toHaveLength(2 * count);
      const order = events.filter((_, i) => i % 2 === 0).map((line) => line.split(":")[0]!);
      expect([...order].sort()).toEqual(ids);
      expect(events).toEqual(order.flatMap((id) => [id + ":enter", id + ":exit"]));
    }
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
});
