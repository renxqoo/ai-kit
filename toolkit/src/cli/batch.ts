import {
  AiKitError,
  serializeError,
  toAiKitError,
  type SerializedError,
} from "../core/errors/index.js";
import type { InvokeRequest, ToolRuntime } from "../core/runtime/index.js";
import type { ToolOutput } from "../core/tool/contract-entry.js";
import { projectFields } from "./export.js";
import type { ToolOptions } from "./options.js";
import { invokeCli } from "./pagination.js";

type Result =
  | ({ ok: true } & ToolOutput)
  | { ok: false; error: SerializedError }
  | { ok: false; skipped: true };
const MAX_BYTES = 16 * 1024 * 1024;

function sizeOf(result: Result) {
  return Buffer.byteLength(JSON.stringify(result));
}

function omit(result: Result): Result {
  if (result.ok) return { ok: true, data: null, meta: { omitted: true } };
  if ("skipped" in result) return result;
  const { type, subtype } = result.error;
  return {
    ok: false,
    error: {
      type,
      subtype: subtype.length <= 128 ? subtype : "omitted",
      message: "Result omitted",
    },
  };
}

/** Keep one result slot per input. Never retry a partially completed batch as a unit. */
export async function invokeBatch(
  runtime: ToolRuntime,
  request: InvokeRequest,
  items: Record<string, unknown>[],
  { concurrency = 8, fields }: ToolOptions,
): Promise<ToolOutput> {
  let next = 0,
    // Two brackets and n - 1 separators for a nonempty status array.
    bytes = items.length + 1,
    overflow = false;
  const results: Result[] = items.map(() => ({ ok: false, skipped: true }));
  async function worker() {
    while (!overflow && !request.signal?.aborted && next < items.length) {
      const index = next++;
      let result: Result;
      try {
        const { data, meta } = await invokeCli(runtime, { ...request, input: items[index] });
        result = {
          ok: true,
          data: fields ? projectFields(data, fields) : data,
          ...(meta ? { meta } : {}),
        };
      } catch (error) {
        result = { ok: false, error: serializeError(toAiKitError(error)) };
      }
      const size = sizeOf(result);
      if (overflow || bytes + size > MAX_BYTES) {
        overflow = true;
        result = omit(result);
        bytes += sizeOf(result);
      } else bytes += size;
      results[index] = result;
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, worker));
  // Cancellation may leave unstarted slots. Even the compact status of an
  // in-flight row can exceed the remaining bytes after a near-limit success.
  bytes += (items.length - next) * sizeOf({ ok: false, skipped: true });
  if (bytes > MAX_BYTES) {
    overflow = true;
    for (const [index, row] of results.entries()) results[index] = omit(row);
  }
  const first = results.find((result) => !result.ok);
  if (first || overflow) {
    const completed = results.filter((row) => row.ok).length;
    const error = first && "error" in first ? first.error : undefined;
    const reason = overflow
      ? "Batch output exceeded 16 MiB"
      : request.signal?.aborted
        ? "Batch cancelled"
        : "Batch failed at item " + (results.indexOf(first!) + 1) + " (" + error?.subtype + ")";
    throw new AiKitError(
      overflow ? "validation" : request.signal?.aborted ? "network" : (error?.type ?? "network"),
      {
        subtype: overflow
          ? "payload_too_large"
          : request.signal?.aborted
            ? "cancelled"
            : "batch_failed",
        message: reason + ". " + completed + " of " + items.length + " succeeded.",
        hint: "Completed writes are not rolled back. Check individual results before retrying.",
        retryable: false,
        details: { results },
      },
    );
  }
  const rows = results.filter((row) => row.ok);
  return {
    data: rows.map((row) => row.data),
    meta: {
      count: items.length,
      ...(request.dryRun ? { dryRun: true } : {}),
      ...(rows.some((row) => row.meta) ? { items: rows.map((row) => row.meta ?? null) } : {}),
    },
  };
}
