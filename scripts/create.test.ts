import { expect, it } from "bun:test";
import toolkit from "../toolkit/package.json";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  realpathSync,
  symlinkSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = join(import.meta.dir, "..");
const mcpDependencies = ["@modelcontextprotocol/sdk", "jsonc-parser", "smol-toml"] as const;

it("MCP packages cannot be installed automatically by a CLI-only consumer", () => {
  for (const name of mcpDependencies) {
    expect(toolkit.dependencies).not.toHaveProperty(name);
    expect(toolkit).not.toHaveProperty(["optionalDependencies", name]);
    expect(toolkit.peerDependenciesMeta[name]?.optional).toBe(true);
  }
});
const generator = join(root, "toolkit/src/create.ts");

async function withStarters(
  check: (fixture: {
    cwd: string;
    run: (...args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
    requests: string[];
  }) => Promise<void>,
) {
  const cwd = mkdtempSync(join(tmpdir(), "toolkit-create-"));
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push(req.method + " " + url.pathname + url.search);
      return url.pathname === "/users/42"
        ? Response.json({ id: "42", name: "Ada" })
        : new Response(null, { status: 404 });
    },
  });
  try {
    const modules = join(cwd, "node_modules");
    mkdirSync(join(modules, "@myriosx"), { recursive: true });
    symlinkSync(join(root, "toolkit"), join(modules, "@myriosx", "toolkit"), "dir");
    symlinkSync(join(root, "node_modules", "zod"), join(modules, "zod"), "dir");
    async function run(...args: string[]) {
      const proc = Bun.spawn([process.execPath, ...args], {
        cwd,
        env: { ...process.env, API_BASE: server.url.origin },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { code, stdout, stderr };
    }
    await check({ cwd, run, requests });
  } finally {
    await server.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
}

it("each starter boots its CLI and MCP configuration and refuses to overwrite a project", async () => {
  await withStarters(async ({ cwd, run }) => {
    for (const template of ["http", "openapi", "sdk"]) {
      const create = await run(generator, template, "--template", template);
      expect(create.code, create.stderr).toBe(0);
      const pkg = await Bun.file(join(cwd, template, "package.json")).json();
      for (const name of mcpDependencies)
        expect(pkg.dependencies[name]).toBe(toolkit.peerDependencies[name]);
      const entry = join(cwd, template, "cli.mjs");
      const args = template === "sdk" ? ["text", "hex", "Hello"] : ["users", "get", "42"];
      const cmd = await run(entry, ...args, "--json");
      expect(cmd.code, cmd.stderr).toBe(0);
      expect(JSON.parse(cmd.stdout).data).toEqual(
        template === "sdk" ? { value: "48656c6c6f" } : { id: "42", name: "Ada" },
      );
      const config = await run(entry, "mcp", "config");
      expect(JSON.parse(config.stdout).mcpServers[template].args).toEqual([
        realpathSync(entry),
        "mcp",
      ]);
      const before = readFileSync(entry, "utf8");
      expect((await run(generator, template, "--template", "sdk")).code).not.toBe(0);
      expect(readFileSync(entry, "utf8")).toBe(before);
    }
    expect((await run(generator, "unused", "--template", "other")).code).not.toBe(0);
    expect(existsSync(join(cwd, "unused"))).toBe(false);
  });
});

for (const template of ["http", "openapi", "sdk"]) {
  it(`the CLI-only ${template} starter runs directly without loading MCP`, async () => {
    await withStarters(async ({ cwd, run, requests }) => {
      const probe = join(cwd, "probe.mjs");
      await Bun.write(
        probe,
        `process.on("exit", () => {
      const modules = Object.keys(require.cache);
      console.error(JSON.stringify(modules.filter(p => p.includes("/mcp/") || p.includes("@modelcontextprotocol/"))));
    });`,
      );
      const flags = template === "http" ? ["--cli-only"] : ["--template", template, "--cli-only"];
      const created = await run(generator, template, ...flags);
      expect(created.code, created.stderr).toBe(0);
      const pkg = await Bun.file(join(cwd, template, "package.json")).json();
      for (const name of mcpDependencies) expect(pkg.dependencies[name]).toBeUndefined();
      expect(created.stdout).not.toContain("mcp config");
      expect(readFileSync(join(cwd, template, "README.md"), "utf8")).not.toContain("mcp config");
      const entry = join(cwd, template, "cli.mjs");
      const help = await run(entry, "--help");
      expect(help.code, help.stderr).toBe(0);
      expect(help.stdout).not.toContain("mcp");
      for (const subcommand of ["config", "--help"]) {
        const disabled = await run(entry, "mcp", subcommand, "--json");
        expect(disabled.code).not.toBe(0);
        expect(disabled.stderr).toContain("mcp_not_enabled");
      }
      const args = template === "sdk" ? ["text", "hex", "Hello"] : ["users", "get", "42"];
      const result = await run("--preload", probe, entry, ...args, "--json");
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stderr)).toEqual([]);
      expect(JSON.parse(result.stdout).data).toEqual(
        template === "sdk" ? { value: "48656c6c6f" } : { id: "42", name: "Ada" },
      );
      expect(requests).toEqual(template === "sdk" ? [] : ["GET /users/42"]);
    });
  });
}

it("rejects malformed starter options before creating any files", async () => {
  await withStarters(async ({ cwd, run }) => {
    for (const flags of [
      ["--cli-only", "--cli-only"],
      ["--cli-only", "--template"],
      ["--template", "sdk", "--template", "http"],
      ["--cli-only", "extra"],
      ["--cli-only=false"],
    ]) {
      expect((await run(generator, "unused", ...flags)).code).not.toBe(0);
      expect(existsSync(join(cwd, "unused"))).toBe(false);
    }
  });
});
