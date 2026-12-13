import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { forAll } from "../../../core/src/__tests__/pbt.js";
import { installBinary } from "../install.js";

const root = resolve(import.meta.dir, "../../../..");
const entry = join(root, "examples/static-cli/src/index.ts");

function run(home: string, ...cmd: string[]) {
  const result = Bun.spawnSync({
    cmd,
    cwd: root,
    timeout: 25000,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

it("MCP config uses the real source entry and never starts the server or installs Bun", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli source "));
  try {
    const config = run(dir, process.execPath, entry, "mcp", "config");
    expect(config.code, config.err).toBe(0);
    expect(JSON.parse(config.out)).toEqual({
      mcpServers: { "demo-cli": { command: process.execPath, args: [entry, "mcp"] } },
    });
    const attempt = run(
      dir,
      process.execPath,
      entry,
      "--install",
      "--dir",
      join(dir, "bin"),
      "--json",
    );
    expect(attempt.code).toBe(2);
    expect(JSON.parse(attempt.err).error.subtype).toBe("standalone_required");
    expect(existsSync(join(dir, "bin"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("a native release can be unpacked, installed and reused from another directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli release "));
  try {
    const build = run(dir, process.execPath, "run", "package:cli", entry, "--outdir", dir);
    expect(build.code, build.err).toBe(0);
    const archive = `demo-cli-0.1.0-${process.platform}-${process.arch}.tar.gz`;
    const digest = createHash("sha256")
      .update(readFileSync(join(dir, archive)))
      .digest("hex");
    expect(readFileSync(join(dir, archive + ".sha256"), "utf8").trim()).toBe(
      digest + "  " + archive,
    );
    const unpack = run(dir, "tar", "-xzf", join(dir, archive), "-C", dir);
    expect(unpack.code, unpack.err).toBe(0);
    const name = process.platform === "win32" ? "demo-cli.exe" : "demo-cli";
    const source = join(dir, name);
    const bin = join(dir, "my bin");
    const path = join(bin, name);
    const guide = run(dir, source, "--install", "--no-json");
    expect(guide.code, guide.err).toBe(0);
    expect(guide.out).toContain(join(dir, ".local", "bin", name));
    expect(guide.out).toContain("demo-cli --help");
    const install = (...args: string[]) =>
      run(dir, source, "--install", "--dir", bin, ...args, "--json");
    for (const arg of ["--help", "--version", "--typo"]) {
      install(arg);
      expect(existsSync(bin)).toBe(false);
    }
    for (const status of ["installed", "unchanged"]) {
      const result = install();
      expect(result.code, result.err).toBe(0);
      expect(JSON.parse(result.out).data).toMatchObject({ status, path });
    }
    const config = run(dir, path, "mcp", "config");
    const settings = JSON.parse(config.out).mcpServers["demo-cli"];
    expect(settings).toEqual({ command: realpathSync(path), args: ["mcp"] });
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "smoke", version: "1" },
      },
    };
    const server = Bun.spawnSync({
      cmd: [settings.command, ...settings.args],
      cwd: dir,
      env: { ...process.env, HOME: dir, USERPROFILE: dir },
      stdin: Buffer.from(JSON.stringify(init) + "\n"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    expect(server.exitCode, server.stderr.toString()).toBe(0);
    expect(JSON.parse(server.stdout.toString()).result.serverInfo).toEqual({
      name: "demo-cli",
      version: "0.1.0",
    });
    const greet = run(dir, path, "hello", "greet", "Alice", "--json");
    expect(JSON.parse(greet.out).data).toEqual({ greeting: "Hello, Alice." });
    rmSync(path);
    writeFileSync(path, "different app");
    expect(install().code).not.toBe(0);
    expect(readFileSync(path, "utf8")).toBe("different app");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

it("installing a release preserves unrelated data and only replaces managed builds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli upgrade "));
  try {
    const source = join(dir, "download");
    const state = join(dir, "preferences");
    const bin = join(dir, "bin");
    writeFileSync(state, "keep");
    let previous = "";
    await forAll({ runs: 12 }, async (rng) => {
      const content = previous && rng.bool() ? previous : rng.string("abcdef012345", 10, 80);
      writeFileSync(source, content);
      const result = await installBinary("example", source, bin);
      expect(result.status).toBe(
        !previous ? "installed" : content === previous ? "unchanged" : "updated",
      );
      expect(readFileSync(result.path, "utf8")).toBe(content);
      expect(readFileSync(state, "utf8")).toBe("keep");
      previous = content;
    });
    const other = join(bin, process.platform === "win32" ? "other.exe" : "other");
    writeFileSync(other, "unrelated");
    await expect(installBinary("other", source, bin)).rejects.toMatchObject({
      subtype: "install_conflict",
    });
    expect(readFileSync(other, "utf8")).toBe("unrelated");
    for (const name of ["", "../bad", "bad/name", "bad\\name", "-bad", ".."]) {
      await expect(installBinary(name, source, bin)).rejects.toMatchObject({
        subtype: "invalid_cli_name",
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
