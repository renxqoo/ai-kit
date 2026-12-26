import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import project from "../package.json";
import toolkit from "../toolkit/package.json";
import { parseReleaseArgs, shouldPublish } from "./npm-release.js";

const root = resolve(import.meta.dir, "..");
const output = join(root, "dist/npm");
const compiler = join(root, "node_modules/typescript/bin/tsc");
const source = join(root, "toolkit");
const registry = "https://registry.npmjs.org/";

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

function build(): Artifact {
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(join(output, ".build-"));
  try {
    run([process.execPath, compiler, "-p", "tsconfig.npm.json", "--outDir", join(dir, "dist")]);
    const { name, version, description, dependencies, peerDependencies, peerDependenciesMeta } =
      toolkit;
    for (const [dep, spec] of Object.entries({ ...dependencies, ...peerDependencies })) {
      assert(!/^(workspace|link|file):/.test(spec), `Unresolved dependency: ${dep}`);
    }
    const exports = Object.fromEntries(
      Object.entries(toolkit.exports).map(([entry, path]) => {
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
      repository: { ...project.repository, directory: "toolkit" },
      type: "module",
      main: exports["."]!.default,
      types: exports["."]!.types,
      exports,
      bin: { "ai-kit": "./dist/ai-kit.js", "create-ai-kit": "./dist/create.js" },
      files: ["dist"],
      dependencies,
      peerDependencies,
      peerDependenciesMeta,
      publishConfig: { access: "public", registry },
    };
    copyFileSync(join(source, "README.md"), join(dir, "README.md"));
    copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    const [packed] = JSON.parse(
      run(["npm", "pack", "--ignore-scripts", "--json", "--cache", join(dir, ".cache")], dir, true),
    );
    const files = new Set<string>(packed.files.map((item: { path: string }) => item.path));
    for (const file of files) {
      assert(
        !file.includes("__tests__") &&
          /^(package\.json|README\.md|LICENSE|dist\/.+\.(js|d\.ts))$/.test(file),
        `Unexpected file: ${file}`,
      );
    }
    assert(files.has("README.md") && files.has("LICENSE"), `Missing README or license for ${name}`);
    assert(files.has("dist/ai-kit.js"), "Missing ai-kit executable");
    assert(files.has("dist/create.js"), "Missing starter generator");
    for (const spec of Object.values(exports)) {
      for (const path of Object.values(spec))
        assert(files.has(path.slice(2)), `Missing ${name} export: ${path}`);
    }
    const file = join(output, packed.filename);
    renameSync(join(dir, packed.filename), file);
    console.log(`Packed ${file} (${files.size} files)`);
    const entries = Object.keys(exports).map((key) => name + key.slice(1));
    return { name, version, file, entries, integrity: packed.integrity };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const npmInstall = [
  "npm",
  "install",
  "--no-audit",
  "--no-fund",
  "--prefer-offline",
  "--ignore-scripts",
];
function checkConsumer(cwd: string, fixture: string) {
  copyFileSync(join(root, "scripts/fixtures", fixture), join(cwd, "consumer.ts"));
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
}

function expectMissingMcp(
  runtime: string,
  entry: string,
  cwd: string,
  expectedPeers: readonly string[],
  ...args: string[]
) {
  const result = Bun.spawnSync([runtime, entry, "mcp", ...args, "--json"], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10000,
  });
  const err = result.stderr.toString();
  assert.equal(result.exitCode, 2, err);
  assert.equal(result.stdout.toString(), "");
  const { error } = JSON.parse(err);
  assert.equal(error.subtype, "missing_mcp_dependency", err);
  assert.ok(expectedPeers.includes(error.details.dependency), err);
  assert.ok(error.hint.includes(error.details.dependency), err);
}

function verifyCliOnly(file: string, generator: string, installer: "npm" | "bun") {
  // Sibling, never child, of the full SDK installation. No peer can resolve
  // through a parent project's node_modules.
  const cwd = mkdtempSync(join(tmpdir(), "ai-kit-direct-"));
  try {
    const app = join(cwd, "direct");
    run([generator, app, "--cli-only"], cwd, true);
    const path = join(app, "package.json");
    const project = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(Object.keys(project.dependencies).sort(), [toolkit.name, "zod"]);
    project.dependencies[toolkit.name] = "file:" + file;
    writeFileSync(path, JSON.stringify(project));
    run(
      installer === "npm" ? npmInstall : [process.execPath, "install", "--ignore-scripts"],
      app,
      true,
    );
    const assertNoPeers = () => {
      const modules = readdirSync(join(app, "node_modules"), {
        recursive: true,
        encoding: "utf8",
      }).map((path) => path.replaceAll("\\", "/"));
      for (const peer of Object.keys(toolkit.peerDependencies)) {
        assert(
          !modules.some((path) => path === peer || path.endsWith("/node_modules/" + peer)),
          installer + " unexpectedly installed " + peer,
        );
      }
    };
    assertNoPeers();
    checkConsumer(app, "cli-consumer.ts");
    const cli = join(app, "node_modules/.bin/ai-kit");
    assert.match(run([cli, "--help"], app, true), /doctor/);
    run([cli, "init", "--base-url", "http://localhost:8787"], app, true);
    writeFileSync(
      join(app, "spec.yaml"),
      "openapi: 3.1.0\npaths:\n  /users:\n    get: { operationId: listUsers }\n",
    );
    run([cli, "add", "spec.yaml"], app, true);
    assert.match(run([cli, "users", "list", "--examples"], app, true), /ai-kit users list/);
    const config = join(app, "ai-kit.config.json");
    writeFileSync(
      config,
      JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), authType: "basic" }),
    );
    function runAuth(runtime: string, ...args: string[]) {
      const child = Bun.spawnSync([runtime, cli, "--no-env", "auth", ...args, "--json"], {
        cwd: app,
        stdin: new TextEncoder().encode("fixture-password\n"),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          AI_KIT_STATE_DIR: join(cwd, "state"),
          AI_KIT_USERNAME: "",
          AI_KIT_PASSWORD: "",
          AI_KIT_TOKEN: "",
        },
      });
      assert.equal(child.exitCode, 0, child.stderr.toString());
      assert.doesNotMatch(child.stdout.toString(), /fixture-password/);
      return JSON.parse(child.stdout.toString()).data;
    }
    for (const runtime of ["node", process.execPath]) {
      const other = runtime === "node" ? process.execPath : "node";
      assert.equal(
        runAuth(runtime, "login", "--username", "fixture", "--password-stdin").authenticated,
        true,
      );
      assert.equal(runAuth(other, "status").authenticated, true);
      assert.equal(runAuth(other, "logout").cleared, true);
      assert.equal(runAuth(runtime, "status").authenticated, false);
      assert.match(run([runtime, cli, "mcp", "--help"], app, true), /mcp/);
      expectMissingMcp(runtime, cli, app, ["@modelcontextprotocol/sdk"]);
      expectMissingMcp(runtime, cli, app, ["@modelcontextprotocol/sdk"], "test");
      const help = run([runtime, "cli.mjs", "--help"], app, true);
      assert.match(help, /users get/);
      assert.doesNotMatch(help, /\bmcp\b/i);
      const result = run([runtime, "consumer.js"], app, true);
      assert.deepEqual(JSON.parse(result), { ok: true, source: "users.get", data: { id: "42" } });
    }
    run(
      [process.execPath, "build", "cli.mjs", "--target=bun", "--outfile", "bundle.js"],
      app,
      true,
    );
    assertNoPeers();
    console.log(
      "Checked isolated " +
        installer +
        " CLI install, types, bundling and direct HTTP calls without MCP.",
    );
    if (installer === "npm") {
      // Adding just the SDK enables protocol startup and self-test. Desktop editing stays optional.
      run(
        [
          ...npmInstall,
          "@modelcontextprotocol/sdk@" + toolkit.peerDependencies["@modelcontextprotocol/sdk"],
        ],
        app,
        true,
      );
      for (const runtime of ["node", process.execPath]) {
        assert.deepEqual(
          JSON.parse(run([runtime, cli, "mcp", "test", "--json"], app, true)).data.tools,
          ["users_list"],
        );
        expectMissingMcp(runtime, cli, app, ["jsonc-parser", "smol-toml"], "config");
      }
      console.log("Checked project stdio with only the optional protocol SDK.");
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function verify({ file, entries }: Artifact) {
  const cwd = mkdtempSync(join(tmpdir(), "ai-kit-npm-"));
  try {
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        dependencies: { ...toolkit.peerDependencies, zod: "^4", [toolkit.name]: "file:" + file },
      }),
    );
    run(npmInstall, cwd);
    const generator = join(cwd, "node_modules/.bin/create-ai-kit");
    for (const installer of ["npm", "bun"] as const) verifyCliOnly(file, generator, installer);
    const projectCli = join(cwd, "node_modules/.bin/ai-kit");
    run([projectCli, "init", "--base-url", "http://127.0.0.1:8787"], cwd, true);
    writeFileSync(
      join(cwd, "openapi.yaml"),
      "openapi: 3.1.0\npaths:\n  /reports:\n    get: { operationId: listReports }\n",
    );
    run([projectCli, "add", "openapi.yaml"], cwd, true);
    for (const runtime of ["node", process.execPath]) {
      const config = JSON.parse(
        run([runtime, projectCli, "mcp", "config", "--client", "cursor", "--json"], cwd, true),
      );
      const launch = config.data.mcpServers["ai-kit"];
      assert.deepEqual(launch.args.slice(1), [
        "--config",
        realpathSync(join(cwd, "ai-kit.config.json")),
        "--no-env",
        "mcp",
      ]);
      const test = JSON.parse(run([launch.command, ...launch.args, "test", "--json"], root, true));
      assert.deepEqual(test.data, { connected: true, count: 1, tools: ["reports_list"] });
    }
    for (const template of ["sdk", "http", "openapi"]) {
      run([generator, template, "--template", template], cwd, true);
      const entry = join(cwd, template, "cli.mjs");
      for (const runtime of ["node", process.execPath]) {
        const result = run([runtime, entry, "tools", "--json"], cwd, true);
        const tool = template === "sdk" ? "text.hex" : "users.get";
        assert(JSON.parse(result).data.some((entry: { name: string }) => entry.name === tool));
      }
    }
    checkConsumer(cwd, "npm-consumer.ts");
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

function release(artifact: Artifact, publish: boolean) {
  const { name, version, file, integrity } = artifact;
  if (publish) {
    run(["npm", "whoami", "--registry", registry]);
    if (!shouldPublish(artifact, publishedIntegrity)) {
      console.log(`${name}@${version} already matches the registry.`);
      return;
    }
  }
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

const { action, publish } = parseReleaseArgs(process.argv.slice(2));
const artifact = build();
if (action !== "pack") verify(artifact);
if (action === "release") release(artifact, publish);
