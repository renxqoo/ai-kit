import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientSettings, clients } from "../mcp-config.js";

for (const client of clients) {
  it(
    "preserves existing " + client + " settings across install, repeated install and removal",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "client settings "));
      try {
        const path = join(dir, "config");
        const key = client === "vscode" ? "servers" : "mcpServers";
        const original =
          client === "codex"
            ? '# keep me\nmodel = "original"\n[mcp_servers.other]\ncommand="existing"\n'
            : '{\n // keep me\n "theme":"dark", "' +
              key +
              '":{"other":{"command":"existing"}},\n}\n';
        writeFileSync(path, original);
        const config = clientSettings(client, "app", {
          command: "/path with spaces",
          args: ["mcp"],
        });
        expect(config.manage("install", path)).toMatchObject({
          changed: true,
          status: "installed",
        });
        expect(config.manage("install", path).changed).toBe(false);
        const current = readFileSync(path, "utf8");
        const other = clientSettings(client, "app", { command: "different", args: [] });
        for (const action of ["install", "uninstall"] as const)
          expect(() => other.manage(action, path)).toThrow();
        expect(readFileSync(path, "utf8")).toBe(current);
        expect(config.manage("uninstall", path).changed).toBe(true);
        expect(config.manage("uninstall", path).status).toBe("absent");
        const result = readFileSync(path, "utf8");
        expect(result).toContain("existing");
        expect(result).toContain("keep me");
        expect(result).not.toContain("path with spaces");
        expect(existsSync(path + ".ai-kit.tmp")).toBe(false);
        writeFileSync(path, "malformed");
        expect(() => config.manage("install", path)).toThrow();
        expect(readFileSync(path, "utf8")).toBe("malformed");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

it("probes the actual CLI over stdio and reports configuration status without running another command", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp probe "));
  try {
    const path = join(dir, "config.toml");
    const run = (action: string) => {
      const p = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "../../../../examples/static-cli/src/index.ts"),
          "mcp",
          action,
          "--client",
          "codex",
          "--path",
          path,
          "--json",
        ],
        { timeout: 10000 },
      );
      expect(p.exitCode, p.stderr.toString()).toBe(0);
      return JSON.parse(p.stdout.toString()).data;
    };
    expect(run("doctor").ready).toBe(false);
    expect(run("install").changed).toBe(true);
    expect(run("doctor").ready).toBe(true);
    expect(run("status").clients[0].status).toBe("installed");
    expect(run("test").tools).toContain("hello_greet");
    expect(run("uninstall").changed).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

it("pre-cancelled installs do not write a configuration file", async () => {
  const { createCli } = await import("../../cli/index.js");
  const { stdioMcp } = await import("../cli.js");
  const dir = mkdtempSync(join(tmpdir(), "cancel install "));
  try {
    const app = createCli({ name: "probe", tools: [], mcp: stdioMcp() });
    const path = join(dir, "app.json");
    const sink = { write() {} };
    expect(
      await app.execute(
        ["mcp", "install", "--client", "vscode", "--path", path],
        { stdout: sink, stderr: sink },
        AbortSignal.abort(),
      ),
    ).toBe(4);
    expect(existsSync(path)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
