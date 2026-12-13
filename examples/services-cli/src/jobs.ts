import { ApiError, PolicyError } from "@myriosx/toolkit/core/errors";
import type { TransactionalStore } from "@myriosx/toolkit/core/store";
import type { TaskSnapshot } from "@myriosx/toolkit/core/tool-contract";

type Job = { started: number; extension: string; fail: boolean; cancelled?: boolean };
const durationMs = 3500;

// Replace this adapter with provider calls. A real service must authorize every ID.
export function demoJobs(store: TransactionalStore, family: string) {
  const key = (id: string) => JSON.stringify([family, id]);
  function snapshot(id: string, job: Job | null): TaskSnapshot {
    if (!job)
      throw new ApiError({ subtype: "unknown_job", message: "No such task in this family" });
    if (job.cancelled) return { id, state: "cancelled" };
    const elapsed = Math.max(0, Date.now() - job.started);
    if (elapsed < durationMs)
      return { id, state: "running", progress: Math.floor((100 * elapsed) / durationMs) };
    if (job.fail) return { id, state: "failed", message: "Simulated provider failure" };
    return {
      id,
      state: "succeeded",
      progress: 100,
      data: { asset: `demo://${family}/${id}.${job.extension}` },
    };
  }
  return {
    async submit(extension: string, fail: boolean): Promise<TaskSnapshot> {
      const id = crypto.randomUUID();
      await store.set<Job>(key(id), { started: Date.now(), extension, fail });
      return { state: "queued", id };
    },
    async status(id: string) {
      return snapshot(id, await store.get<Job>(key(id)));
    },
    async cancel(id: string) {
      return store.transact<TaskSnapshot, Job>(key(id), (tx) => {
        const job = tx.read();
        const current = snapshot(id, job);
        if (current.state === "cancelled") return current;
        if (current.state !== "running")
          throw new PolicyError({ subtype: "already_finished", message: "Task already finished" });
        tx.write({ ...job!, cancelled: true });
        return { id, state: "cancelled" };
      });
    },
  };
}
