import { expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("the service adapters keep permission checks ahead of replay and prompts out of audit and receipt storage", () => {
  const dir = mkdtempSync(join(tmpdir(), "service demo "));
  try {
    function call(args: string[], readOnly = false) {
      const child = Bun.spawnSync({
        cmd: [process.execPath, join(import.meta.dir, "index.ts"), ...args, "--json"],
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
        env: {
          ...process.env,
          AI_KIT_DEMO_DIR: dir,
          DEMO_AUDIT: "1",
          DEMO_READ_ONLY: readOnly ? "1" : "0",
        },
      });
      const output = child.exitCode === 0 ? child.stdout : child.stderr;
      return { code: child.exitCode, ...JSON.parse(output.toString()) };
    }
    const prompt = "project-private-text";
    const image = ["images", "generate", prompt, "--yes", "--idempotency-key", "one"];
    const initial = call(image);
    expect(initial).toMatchObject({ ok: true, meta: { replayed: false } });
    expect(call(image, true)).toMatchObject({ code: 6, error: { subtype: "read_only" } });
    expect(call(image)).toMatchObject({ data: initial.data, meta: { replayed: true } });
    expect(call(["articles", "publish", "draft", "--yes"])).toMatchObject({
      code: 1,
      error: { subtype: "operation_failed" },
    });
    const { data } = call(["videos", "start", prompt, "--yes"]);
    expect(data.state).toBe("queued");
    expect(call(["reports", "status", data.id])).toMatchObject({
      code: 1,
      error: { subtype: "unknown_job" },
    });
    const files = join(dir, "services-demo", "data");
    const names = readdirSync(files);
    expect(names.filter((name) => name.startsWith("audit-"))).toHaveLength(6);
    for (const name of names) expect(readFileSync(join(files, name), "utf8")).not.toContain(prompt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("the template publishes a usable MCP launch configuration for the same entry point", () => {
  const entry = join(import.meta.dir, "index.ts");
  const child = Bun.spawnSync([process.execPath, entry, "mcp", "config"], { timeout: 5000 });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toEqual({
    mcpServers: { services: { command: process.execPath, args: [entry, "mcp"] } },
  });
});

it("one CLI routes each explicitly registered encoding with positional and named input", () => {
  const entry = join(import.meta.dir, "index.ts");
  for (const [name, value] of [
    ["hex", "e4bda0e5a5bd"],
    ["base64", "5L2g5aW9"],
  ] as const) {
    for (const args of [["你好"], ["--text", "你好"]]) {
      const result = Bun.spawnSync([process.execPath, entry, "text", name, ...args, "--json"], {
        timeout: 5000,
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toMatchObject({
        source: "text." + name,
        data: { value },
      });
    }
  }
});
