import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { executableName, sha256 } from "../packages/cli/src/install.js";

function run(cmd: string[]) {
  const result = Bun.spawnSync({
    cmd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 120_000,
  });
  if (result.exitCode !== 0) throw new Error(`${cmd[0]} failed to build or inspect the CLI`);
  return result.stdout.toString().trim();
}

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { outdir: { type: "string", default: "dist" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help || positionals.length > 1) {
    console.log(
      "Usage: bun run package:cli [entry.ts] [--outdir dist]\nDefaults to examples/static-cli/src/index.ts on the current OS and CPU.",
    );
    if (!values.help) process.exitCode = 2;
    return;
  }
  const entry = resolve(positionals[0] ?? "examples/static-cli/src/index.ts");
  const out = resolve(values.outdir);
  mkdirSync(out, { recursive: true });
  const temp = mkdtempSync(join(out, ".package-"));
  try {
    const binary = join(temp, executableName("cli"));
    run([
      process.execPath,
      "compile",
      entry,
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--outfile",
      binary,
    ]);
    const reported = run([binary, "--version"]);
    const match = /^([^/]+)\/([a-zA-Z0-9][a-zA-Z0-9._+-]*)$/.exec(reported);
    if (!match) throw new Error("CLI --version must print name/version");
    const name = match[1]!;
    const filename = executableName(name);
    const archive = `${name}-${match[2]}-${process.platform}-${process.arch}.tar.gz`;
    renameSync(binary, join(temp, filename));
    const packed = join(temp, archive);
    run(["tar", "-czf", packed, "-C", temp, filename]);
    const digest = await sha256(packed);
    writeFileSync(packed + ".sha256", `${digest}  ${archive}\n`);
    const path = join(out, archive);
    renameSync(packed, path);
    renameSync(packed + ".sha256", path + ".sha256");
    console.log(
      `Built ${path}\nSHA-256: ${digest}\nUnpack the archive and run ./${filename} --install to install or update.`,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
