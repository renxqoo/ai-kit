import { InternalError } from "../errors/index.js";
import { isStructuredData } from "../tool/contract.js";
import type { ToolOutput } from "../tool/types.js";
import { isPlainRecord } from "../tool/json.js";

// Materialize JSON directly without encoding and reparsing the entire payload.
// Only ancestors are tracked so shared objects keep JSON's independent copies.
function copyValue(raw: unknown, key: string, parents?: Set<object>): unknown {
  let value = raw;
  let encode: unknown;
  if (raw !== null && (typeof raw === "object" || typeof raw === "function")) {
    encode = (raw as { toJSON?: unknown }).toJSON;
    if (typeof encode === "function") value = Reflect.apply(encode, raw, [key]);
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "boolean"
  )
    return value;
  if (typeof value === "number" && Number.isFinite(value)) return value === 0 ? 0 : value;
  if (typeof value !== "object") throw new TypeError("Invalid JSON value");
  if (parents?.has(value)) throw new TypeError("Invalid JSON value");
  const seen = parents ?? new Set<object>();
  seen.add(value);
  if (Array.isArray(value)) {
    const length = value.length;
    const list = new Array<unknown>(length);
    for (let i = 0; i < length; i++) {
      const item = copyValue(value[i], String(i), seen);
      if (item === undefined) throw new TypeError("Missing array item");
      list[i] = item;
    }
    seen.delete(value);
    return list;
  }
  if (!isPlainRecord(value)) throw new TypeError("Invalid JSON object");
  const result: Record<string, unknown> = {};
  for (const field in value) {
    if (!Object.hasOwn(value, field)) continue;
    const child = field === "toJSON" && value === raw ? encode : value[field];
    const item = copyValue(child, field, seen);
    if (item === undefined) continue;
    if (field === "__proto__") {
      Object.defineProperty(result, field, {
        value: item,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else result[field] = item;
  }
  seen.delete(value);
  return result;
}

/** Materialize once so observers, getters and toJSON cannot change a later adapter response. */
export function snapshotOutput(
  tool: string | undefined,
  output: ToolOutput,
  committedWrite: boolean,
): ToolOutput {
  try {
    const { data, meta } = output;
    const result = copyValue(data, "data");
    if (!isStructuredData(result)) throw new TypeError("Invalid tool output shape");
    if (meta === undefined) return { data: result };
    const metadata = copyValue(meta, "meta");
    if (!isPlainRecord(metadata)) throw new TypeError("Invalid tool output shape");
    for (const _ in metadata) return { data: result, meta: metadata };
    return { data: result };
  } catch {
    throw outputViolation(tool, committedWrite);
  }
}

// Keep provider exceptions and serialization diagnostics out of the error.
export function outputViolation(tool: string | undefined, committedWrite: boolean) {
  const source = tool === undefined ? "An idempotent operation" : `Tool "${tool}"`;
  return new InternalError({
    subtype: "contract_violation",
    message: `${source} must return JSON-compatible data (object, array or null) and optional object metadata`,
    retryable: false,
    ...(committedWrite
      ? { hint: "Check whether the write took effect before resubmitting it." }
      : {}),
  });
}
