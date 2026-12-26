import { constants, statSync, type BigIntStats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { ValidationError } from "../errors/index.js";
import { localUpload } from "./upload.js";

function unavailable(): never {
  throw new ValidationError({
    subtype: "invalid_argument",
    message: "The upload must be a readable, unchanged regular file",
  });
}

function inspect(path: string) {
  try {
    const stat = statSync(path, { bigint: true });
    if (stat.isFile() && stat.size <= Number.MAX_SAFE_INTEGER) return stat;
  } catch {
    // Keep absolute paths out of errors, hook payloads and CLI output.
  }
  unavailable();
}

/** Supply a local, replayable file to an OpenAPI file field without buffering its contents. */
export function uploadFile(path: string, contentType?: string) {
  const location = resolve(path);
  const original = inspect(location);
  function check(current: BigIntStats) {
    for (const key of ["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const) {
      if (current[key] !== original[key]) unavailable();
    }
  }
  // Only overlapping positional reads of this exact uploadFile value share a
  // descriptor. No shared cursor, byte cache, or open handle between idle pulls.
  let current: { file: Promise<FileHandle>; readers: number } | undefined;
  async function openChecked() {
    const file = await open(location, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      check(await file.stat({ bigint: true }));
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  }
  return localUpload(basename(location), contentType, {
    size: Number(original.size),
    check: () => check(inspect(location)),
    async read(offset, length) {
      const shared = current !== undefined;
      const lease = (current ??= { file: openChecked(), readers: 0 });
      lease.readers++;
      let handle: FileHandle | undefined;
      try {
        handle = await lease.file;
        // Recheck the path even if an older descriptor still points at a valid file.
        if (shared) check(await stat(location, { bigint: true }));
        const { buffer, bytesRead } = await handle.read(
          Buffer.allocUnsafe(length),
          0,
          length,
          offset,
        );
        check(await handle.stat({ bigint: true }));
        if (!bytesRead) unavailable();
        return bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
      } catch {
        unavailable();
      } finally {
        if (--lease.readers === 0) {
          current = undefined;
          try {
            await handle?.close();
          } catch {
            unavailable();
          }
        }
      }
    },
  });
}
