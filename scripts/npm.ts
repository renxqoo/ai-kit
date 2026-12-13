import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import project from "../package.json";
import { parseReleaseArgs, planRelease } from "./npm-release.js";

const root = resolve(import.meta.dir, "..");
const output = join(root, "dist/npm");
const compiler = join(root, "node_modules/typescript/bin/tsc");
const packages = ["core", "mcp", "cli"];
const registry = "https://registry.npmjs.org/";

type Source = {
  name: string;
  version: string;
  description: string;
  exports: Record<string, string>;
  dependencies: Record<string, string>;
};

type Artifact = {
  name: string;
  version: string;
  file: string;
  integrity: string;
  entries: string[];
};

function run(cmd: string[], cwd = root, capture = false) {
  const child = Bun.spawnSync({
    cmd,
    cwd,
    stdin: "inherit",
    stdout: capture ? "pipe" : "inherit",
    stderr: "inherit",
  });
  if (child.exitCode !== 0) throw new Error(`Failed: ${cmd.join(" ")}`);
  return capture ? child.stdout!.toString().trim() : "";
}

function build(): Artifact[] {
  mkdirSync(output, { recursive: true });
  const scratch = mkdtempSync(join(output, ".build-"));
  const versions = new Map<string, string>();
  try {
    run([process.execPath, compiler, "-p", "tsconfig.npm.json", "--outDir", scratch]);
    return packages.map((pkg) => {
      const source = join(root, "packages", pkg);
      const dir = join(scratch, pkg);
      const info: Source = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
      const { name, version, description } = info;
      // Only already-built libraries may be dependencies. This also checks release order.
      const dependencies = { ...info.dependencies };
      for (const [dep, spec] of Object.entries(dependencies)) {
        if (spec === "workspace:*" && versions.has(dep)) dependencies[dep] = versions.get(dep)!;
        assert(
          !/^(workspace|link|file):/.test(dependencies[dep]!),
          `Unresolved dependency: ${name} -> ${dep}`,
        );
      }
      const exports = Object.fromEntries(
        Object.entries(info.exports).map(([entry, path]) => {
          assert(path.startsWith("./src/") && path.endsWith(".ts"), `Unsupported export ${path}`);
          const base = "./dist/" + path.slice(6, -3);
          return [entry, { types: base + ".d.ts", default: base + ".js" }];
        }),
      );
      const manifest = {
        name,
        version,
        description,
        license: project.license,
        repository: { ...project.repository, directory: "packages/" + pkg },
        type: "module",
        main: exports["."]!.default,
        types: exports["."]!.types,
        exports,
        files: ["dist"],
        dependencies,
        publishConfig: { access: "public", registry },
      };
      renameSync(join(dir, "src"), join(dir, "dist"));
      copyFileSync(join(source, "README.md"), join(dir, "README.md"));
      copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
      writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
      const [packed] = JSON.parse(
        run(
          ["npm", "pack", "--ignore-scripts", "--json", "--cache", join(scratch, ".cache")],
          dir,
          true,
        ),
      );
      const files = new Set<string>(packed.files.map((item: { path: string }) => item.path));
      for (const file of files) {
        assert(
          !file.includes("__tests__") &&
            /^(package\.json|README\.md|LICENSE|dist\/.+\.(js|d\.ts))$/.test(file),
          `Unexpected file: ${file}`,
        );
      }
      assert(
        files.has("README.md") && files.has("LICENSE"),
        `Missing README or license for ${name}`,
      );
      for (const spec of Object.values(exports)) {
        for (const path of Object.values(spec))
          assert(files.has(path.slice(2)), `Missing ${name} export: ${path}`);
      }
      const file = join(output, packed.filename);
      renameSync(join(dir, packed.filename), file);
      versions.set(name, version);
      console.log(`Packed ${file} (${files.size} files)`);
      const entries = Object.keys(exports).map((key) => name + key.slice(1));
      return { name, version, file, entries, integrity: packed.integrity };
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function verify(artifacts: Artifact[]) {
  const cwd = mkdtempSync(join(tmpdir(), "ai-kit-npm-"));
  try {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
    run(
      [
        "npm",
        "install",
        "--no-audit",
        "--no-fund",
        "--prefer-offline",
        "--ignore-scripts",
        "zod@^4",
        ...artifacts.map((a) => a.file),
      ],
      cwd,
    );
    copyFileSync(join(root, "scripts/fixtures/npm-consumer.ts"), join(cwd, "consumer.ts"));
    run(
      [
        process.execPath,
        compiler,
        "--strict",
        "--target",
        "esnext",
        "--module",
        "nodenext",
        "consumer.ts",
      ],
      cwd,
    );
    const entries = artifacts.flatMap((a) => a.entries);
    for (const runtime of ["node", process.execPath]) {
      const result = run([runtime, "consumer.js", ...entries], cwd, true);
      assert.deepEqual(JSON.parse(result), {
        ok: true,
        source: "hello.greet",
        data: { greeting: "ADA" },
      });
    }
    console.log(
      `Checked ${entries.length} public imports, MCP and CLI execution on Node and Bun, plus TypeScript declarations and inference.`,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function publishedIntegrity(id: string): string | undefined {
  const result = Bun.spawnSync({
    cmd: ["npm", "view", id, "dist.integrity", "--json", "--prefer-online", "--registry", registry],
    cwd: root,
  });
  const value = JSON.parse(result.stdout.toString() || "null");
  if (result.exitCode !== 0 && value?.error?.code === "E404") return undefined;
  if (result.exitCode !== 0 || typeof value !== "string" || !value) {
    throw new Error(`Cannot check ${id}. ${result.stderr.toString()}`);
  }
  return value;
}

function release(artifacts: Artifact[], publish: boolean) {
  if (publish) run(["npm", "whoami", "--registry", registry]);
  const pending = publish ? planRelease(artifacts, publishedIntegrity) : artifacts;
  if (!pending.length) console.log("All packages already match the registry.");
  for (const { name, version, file, integrity } of pending) {
    const digest = createHash("sha512").update(readFileSync(file)).digest("base64");
    assert.equal("sha512-" + digest, integrity, `Archive changed after packing: ${name}`);
    const args = [
      "npm",
      "publish",
      file,
      "--registry",
      registry,
      "--access",
      "public",
      "--ignore-scripts",
    ];
    if (publish) {
      run(args);
    } else {
      const result = JSON.parse(
        run([...args, "--dry-run", "--offline", "--json", "--loglevel=error"], root, true),
      );
      const metadata = result[name] ?? result;
      assert.equal(metadata.id, name + "@" + version);
      assert.equal(metadata.integrity, integrity);
      console.log(`Dry run passed for ${metadata.id} (no upload)`);
    }
  }
}

const { action, publish } = parseReleaseArgs(process.argv.slice(2));
const artifacts = build();
if (action !== "pack") verify(artifacts);
if (action === "release") release(artifacts, publish);
