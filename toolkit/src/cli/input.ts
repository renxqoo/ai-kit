import { createReadStream, fstatSync, readFileSync, statSync } from "node:fs";
import { addAbortSignal } from "node:stream";
import { makeCancelledError, waitWithSignal } from "../core/store/concurrency.js";
import { ValidationError } from "../core/errors/index.js";
import { DEFAULT_MAX_JSON_BYTES, isPlainRecord, parseSafeJson } from "../core/tool/json.js";

// An embedding process may also host an MCP server with a different request budget.
export function cliInputLimit() {
  const raw = process.env.AI_KIT_CLI_MAX_INPUT_BYTES;
  if (!raw) return DEFAULT_MAX_JSON_BYTES;
  const bytes = Number(raw);
  if (!Number.isSafeInteger(bytes) || bytes < 1024 || bytes > 64 * 1024 * 1024)
    throw new ValidationError({
      subtype: "invalid_config",
      message: "AI_KIT_CLI_MAX_INPUT_BYTES must be an integer between 1024 and 67108864",
    });
  return bytes;
}

export async function readBoundedStdin(signal?: AbortSignal): Promise<string> {
  const maxBytes = cliInputLimit();
  // Bun.stdin.stream() restarts redirected regular files at offset zero.
  // Read descriptor 0 directly so the parent and child share a cursor.
  const chunks: Buffer[] = [];
  let total = 0;
  // A pending filesystem read on a pipe can keep the process alive after cancellation.
  const stream = fstatSync(0).isFile()
    ? createReadStream("", { fd: 0, autoClose: false })
    : process.stdin;
  if (signal) addAbortSignal(signal, stream);
  for await (const chunk of stream) {
    // Hosts may have called process.stdin.setEncoding() before starting the CLI.
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += bytes.length;
    if (total > maxBytes) {
      throw new ValidationError({
        subtype: "payload_too_large",
        message: `JSON payload exceeds ${maxBytes} bytes`,
        details: { param: "input" },
      });
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function readBoundedInputFile(path: string): string {
  const maxBytes = cliInputLimit();
  try {
    const st = statSync(path);
    if (!st.isFile()) {
      throw new ValidationError({
        subtype: "invalid_input_file",
        message: `--input-file "${path}" is not a regular file`,
        details: { param: "--input-file" },
      });
    }
    if (st.size > maxBytes) {
      throw new ValidationError({
        subtype: "payload_too_large",
        message: `--input-file "${path}" exceeds ${maxBytes} bytes`,
        details: { param: "--input-file" },
      });
    }
    return readFileSync(path, "utf8");
  } catch (cause) {
    if (cause instanceof ValidationError) throw cause;
    throw new ValidationError({
      subtype: "invalid_input_file",
      message: `Failed to read --input-file "${path}"`,
      details: { param: "--input-file" },
      cause,
    });
  }
}

/** Explicit documents take precedence over a pipe. Business arguments never consume stdin. */
export async function readInputDocument(
  inlineJson: string | undefined,
  inputFile: string | undefined,
  readStdin?: (signal?: AbortSignal) => Promise<string>,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | Record<string, unknown>[] | undefined> {
  if (inlineJson !== undefined && inputFile !== undefined) {
    throw new ValidationError({
      subtype: "conflicting_input",
      message: "--input and --input-file are mutually exclusive",
    });
  }

  const explicit = inlineJson === "-" || inputFile === "-";
  let jsonSource: string | undefined;
  if (!explicit && inlineJson !== undefined) jsonSource = inlineJson;
  else if (!explicit && inputFile !== undefined) jsonSource = readBoundedInputFile(inputFile);
  else if (readStdin) {
    if (signal?.aborted) throw makeCancelledError("Input cancelled", signal.reason);
    jsonSource = (await waitWithSignal(readStdin(signal), signal, "Input cancelled")).trim();
    if (!explicit && !jsonSource) return;
  } else if (explicit) {
    throw new ValidationError({
      subtype: "missing_required",
      message: "Pipe JSON into stdin when using -",
    });
  } else return;
  const parsed = parseSafeJson(jsonSource, cliInputLimit());
  if (Array.isArray(parsed)) {
    if (parsed.length > 0 && parsed.length <= 1000 && parsed.every(isPlainRecord)) return parsed;
    throw new ValidationError({
      subtype: "invalid_json",
      message: "Batch input requires 1 to 1000 JSON objects",
    });
  }
  if (!isPlainRecord(parsed)) {
    throw new ValidationError({
      subtype: "invalid_json",
      message: "Tool JSON input must be a JSON object or an array of objects",
    });
  }
  return parsed;
}
