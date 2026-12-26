import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMemoryStore } from "@myriosx/toolkit/core/store";
import { createOpsCli } from "../cli.js";

const rootDir = resolve(import.meta.dir, "../../../..");

async function command(dir: string, ...args: string[]) {
  const child = Bun.spawn({
    cmd: [process.execPath, "run", "--silent", "ops", ...args, "--json"],
    cwd: rootDir,
    env: { ...process.env, AI_KIT_OPS_DIR: dir },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10000,
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  expect(code === 0 ? err : out).toBe("");
  return { code, ...JSON.parse(code === 0 ? out : err) };
}

test("inspection, previews, invalid writes and MCP never create a deployment directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "ops preview "));
  try {
    const dir = join(root, "state");
    const run = (...args: string[]) => command(dir, ...args);
    const list = await run("release", "list");
    expect(list.data).toContainEqual((await run("release", "info", "v1.1.0")).data);
    expect(await run("deploy", "v1.2.0", "--env", "prod", "--dry-run", "--yes")).toMatchObject({
      code: 0,
      data: { from: "v1.0.0", to: "v1.2.0", revision: 0 },
      meta: { dryRun: true },
    });
    for (const action of ["deploy", "rollback"]) {
      expect((await run(action, "v1.1.0", "--yes")).code).toBe(2);
      expect((await run(action, "v1.1.0", "--env", "production", "--yes")).code).toBe(2);
      expect((await run(action, "v1.1.0", "--env", "prod")).code).toBe(10);
    }
    expect((await run("mcp", "config")).error.subtype).toBe("mcp_not_enabled");
    expect((await run("status")).data.map((row: { revision: number }) => row.revision)).toEqual([
      0, 0,
    ]);
    expect(existsSync(dir)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("independent CLI processes serialize changes, preserve failed attempts and replay exact requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ops writes "));
  try {
    const run = (...args: string[]) => command(dir, ...args, "--env", "prod");
    const race = await Promise.all(
      ["v1.1.0", "v1.2.0"].map((v) => run("deploy", v, "--if-revision", "0", "--yes")),
    );
    expect(race.map((r) => r.code).sort()).toEqual([0, 6]);
    expect(race.find((r) => !r.ok).error.subtype).toBe("stale_plan");
    const active = race.find((r) => r.ok).data.to;
    const fail = () => run("deploy", "v1.3.0-rc.1", "--yes", "--idempotency-key", "attempt");
    expect(await fail()).toMatchObject({
      code: 1,
      error: {
        subtype: "health_check_failed",
        details: { from: active, revision: 2, status: "rolled_back" },
      },
    });
    expect((await run("status")).data).toEqual([
      { env: "prod", active, previous: "v1.0.0", revision: 2, healthy: true },
    ]);
    expect((await run("rollback", "--dry-run")).data).toMatchObject({
      from: active,
      to: "v1.0.0",
      revision: 2,
    });
    const rollback = () =>
      run("rollback", "--yes", "--if-revision", "2", "--idempotency-key", "undo");
    const retry = await Promise.all([rollback(), rollback()]);
    expect(retry.map((r) => r.data.replayed).sort()).toEqual([false, true]);
    expect((await fail()).error.details).toMatchObject({ revision: 2, replayed: true });
    expect((await run("deploy", active, "--yes", "--idempotency-key", "undo")).error.subtype).toBe(
      "idempotency_conflict",
    );
    expect((await run("status")).data[0]).toMatchObject({
      active: "v1.0.0",
      previous: null,
      revision: 3,
    });
    const history = (await run("deploy", "history")).data;
    expect(history.map((row: { status: string }) => row.status)).toEqual([
      "succeeded",
      "rolled_back",
      "succeeded",
    ]);
    expect(JSON.stringify(history)).not.toContain("undo");
    const logs = (await run("logs", "--tail", "2")).data;
    expect(logs).toHaveLength(2);
    expect(logs[1]).toMatchObject({ revision: 2, probe: "GET /health 503 index unavailable" });
    expect((await command(dir, "deploy", "history", "--env", "staging")).data).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only canonical keys are stored and replayed across caller spellings", async () => {
  const keys = ["key", " key", "key  ", "  key  "];
  for (const version of ["v1.1.0", "v1.3.0-rc.1"])
    for (const first of keys) {
      const store = createMemoryStore();
      const { runtime } = createOpsCli(store);
      const input = { env: "prod", version };
      const apply = (idempotencyKey: string) =>
        runtime.invoke({ tool: "deploy", input, confirmed: true, idempotencyKey });
      for (const [i, key] of [first, ...keys].entries()) {
        const result = await apply(key);
        expect(result.ok).toBe(version === "v1.1.0");
        expect(result.ok ? result.data : result.error.details).toMatchObject({
          revision: 1,
          replayed: i > 0,
        });
        const journal = await store.get<{ events: { key: string }[] }>("prod");
        expect(journal?.events.map((e) => e.key)).toEqual(["key"]);
      }
    }
});

test("a journal with a noncanonical key stops the write before another action", async () => {
  const store = createMemoryStore();
  const { runtime } = createOpsCli(store);
  const apply = (version: string) =>
    runtime.invoke({
      tool: "deploy",
      input: { env: "prod", version },
      confirmed: true,
      idempotencyKey: "key",
    });
  await apply("v1.1.0");
  const journal = (await store.get<{ events: { key: string }[] }>("prod"))!;
  for (const bad of [" key", "key ", ""]) {
    journal.events[0]!.key = bad;
    await store.set("prod", journal);
    expect(await apply("v1.2.0")).toMatchObject({
      ok: false,
      error: { subtype: "invalid_journal" },
    });
    expect(await store.get("prod")).toEqual(journal);
  }
});

test("all 125 three-step traces preserve the healthy chain and consume rollback targets", async () => {
  const actions = ["v1.1.0", "v1.2.0", "v1.3.0-rc.1", "previous", "initial"];
  for (let trace = 0; trace < actions.length ** 3; trace++) {
    const { runtime } = createOpsCli(createMemoryStore());
    let current = "v1.0.0";
    let past: string[] = [];
    let revision = 0;
    for (let step = 0; step < 3; step++) {
      const action = actions[Math.floor(trace / actions.length ** step) % actions.length]!;
      const undo = action === "initial" || action === "previous";
      const version = action === "initial" ? "v1.0.0" : action === "previous" ? undefined : action;
      const result = await runtime.invoke({
        tool: undo ? "rollback" : "deploy",
        input: { env: "prod", version },
        confirmed: true,
      });
      const label = `trace ${trace}, step ${step}, ${action}`;
      if (version === current || (undo && !past.length)) {
        expect(result.ok ? "success" : result.error.category, label).toBe("validation");
      } else if (action === "v1.3.0-rc.1") {
        expect(result.ok ? "success" : result.error.subtype, label).toBe("health_check_failed");
        revision++;
      } else {
        expect(result.ok, label).toBe(true);
        revision++;
        if (undo) {
          current = version ?? past.at(-1)!;
          past = version ? [] : past.slice(0, -1);
        } else {
          past.push(current);
          current = action;
        }
      }
      const status = await runtime.invoke({ tool: "status" });
      expect(status.ok && status.data, label).toEqual([
        { env: "staging", active: "v1.0.0", previous: null, revision: 0, healthy: true },
        { env: "prod", active: current, previous: past.at(-1) ?? null, revision, healthy: true },
      ]);
    }
  }
});
