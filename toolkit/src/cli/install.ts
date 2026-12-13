import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ValidationError } from "../core/errors/index.js";
import { expandHomeDir, withSqliteLock } from "../core/store/local.js";

export const standalone = typeof Bun !== "undefined" && Bun.isStandaloneExecutable;

export function executableName(name: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) || name.endsWith(".")) {
    throw new ValidationError({
      subtype: "invalid_cli_name",
      message: "Expected a portable executable name without a path",
    });
  }
  return process.platform === "win32" ? name + ".exe" : name;
}

export async function sha256(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest("hex");
}

/** A receipt only authorizes replacement of the bytes we previously installed. */
export async function installBinary(
  name: string,
  source: string,
  directory: string,
  signal?: AbortSignal,
) {
  const filename = executableName(name);
  const dir = resolve(expandHomeDir(directory));
  const path = join(dir, filename);
  const state = join(dir, ".ai-kit-installs");
  const receipt = join(state, filename + ".sha256");
  const existingState = lstatSync(state, { throwIfNoEntry: false });
  if (existingState && !existingState.isDirectory()) {
    throw new ValidationError({
      subtype: "install_conflict",
      message: "Expected a local installation directory at " + state,
    });
  }
  mkdirSync(dir, { recursive: true });
  return withSqliteLock(
    state,
    filename,
    async () => {
      const current = lstatSync(path, { throwIfNoEntry: false });
      let previous: string | undefined;
      if (current) {
        const managed = current.isFile() && lstatSync(receipt, { throwIfNoEntry: false })?.isFile();
        if (managed) previous = await sha256(path);
        if (!previous || !readFileSync(receipt, "utf8").split("\n").includes(previous)) {
          throw new ValidationError({
            subtype: "install_conflict",
            message: `Refusing to replace an unmanaged or modified file at ${path}`,
            hint: "Choose a different directory with --install --dir <path>",
          });
        }
      }
      const digest = await sha256(source);
      if (previous === digest) return { status: "unchanged", path };
      const staging = mkdtempSync(join(state, "install-"));
      try {
        const next = join(staging, "binary");
        copyFileSync(source, next);
        chmodSync(next, 0o755);
        if ((await sha256(next)) !== digest)
          throw new Error("The executable changed during installation");
        signal?.throwIfAborted();
        // Record both sides before switching. Either file remains recognizable after interruption.
        const pending = join(staging, "receipt.sha256");
        writeFileSync(pending, [digest, previous].join("\n"), { mode: 0o600 });
        renameSync(pending, receipt);
        if (previous) renameSync(next, path);
        else linkSync(next, path);
        return { status: previous ? "updated" : "installed", path };
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    },
    { signal },
  );
}

export async function installCommand(name: string, args: readonly string[], signal?: AbortSignal) {
  if (!standalone) {
    throw new ValidationError({
      subtype: "standalone_required",
      message: "Run --install on the compiled CLI executable",
    });
  }
  const dir =
    args.length === 0
      ? join(homedir(), ".local", "bin")
      : args.length === 1 && args[0]?.startsWith("--dir=")
        ? args[0].slice(6)
        : args.length === 2 && args[0] === "--dir"
          ? args[1]
          : undefined;
  if (!dir || dir.startsWith("-")) {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: `Usage: ${name} --install [--dir <path>]`,
    });
  }
  const result = await installBinary(name, process.execPath, dir, signal);
  const found = Bun.which(name);
  return { ...result, onPath: Boolean(found && realpathSync(found) === realpathSync(result.path)) };
}
