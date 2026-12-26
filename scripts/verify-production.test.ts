import { expect, it } from "bun:test";
import { join } from "node:path";

for (const mode of ["drain", "http"]) {
  it(
    "the " + mode + " benchmark isolates load levels and excludes warmup from measured transfers",
    async () => {
      const runner = Bun.spawn([process.execPath, join(import.meta.dir, "verify-production.ts")], {
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15000,
        env: {
          SOAK_MODE: mode,
          SOAK_FILE_MIB: "1",
          SOAK_CONCURRENCY: "2,8",
          SOAK_SOURCES: "2",
          SOAK_UPLOADS: "13",
        },
      });
      const [status, out, err] = await Promise.all([
        runner.exited,
        runner.stdout.text(),
        runner.stderr.text(),
      ]);
      expect(status, err).toBe(0);
      const rows = out
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(rows.map((row) => row.concurrency)).toEqual([2, 8]);
      for (const row of rows) {
        expect(row).toMatchObject({
          mode,
          sources: 2,
          measuredUploads: 13,
          invocations: 13 + row.concurrency * 2,
          errors: 0,
          retries: 0,
        });
        expect(row.measuredMiB).toBeCloseTo(13, 1);
        expect(row.uploadedMiB).toBe(row.invocations);
        expect(row.peak).toBeGreaterThan(1);
        expect(row.peak).toBeLessThanOrEqual(row.concurrency);
        expect(row.p50Ms).toBeGreaterThan(0);
        expect(row.p95Ms).toBeGreaterThanOrEqual(row.p50Ms);
        expect(row.p99Ms).toBeGreaterThanOrEqual(row.p95Ms);
        expect(row.uploadsPerSecond).toBeGreaterThan(0);
        expect(row.peakRssMiB).toBeGreaterThan(0);
      }
    },
    20000,
  );
}
