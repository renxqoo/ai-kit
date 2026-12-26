import { ValidationError } from "../errors/index.js";

export const DEFAULT_MAX_JSON_BYTES = 1024 * 1024;
export const MAX_DEPTH = 64;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Fast, safe JSON parsing using native JSON.parse + byte limit + prototype pollution guard. */
export function parseSafeJson(raw: string, maxBytes = DEFAULT_MAX_JSON_BYTES): unknown {
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes > maxBytes) {
    throw new ValidationError({
      subtype: "payload_too_large",
      message: `JSON payload exceeds ${maxBytes} bytes`,
      details: { param: "input" },
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new ValidationError({
      subtype: "invalid_json",
      message: "Input is not valid JSON",
      details: { param: "input" },
      cause,
    });
  }
  assertNoUnsafeKeys(parsed);
  return parsed;
}

export function assertNoUnsafeKeys(value: unknown, depth = 0): void {
  if (depth > MAX_DEPTH) {
    throw new ValidationError({
      subtype: "payload_too_deep",
      message: `JSON payload exceeds maximum nesting depth (${MAX_DEPTH})`,
      details: { param: "input" },
    });
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertNoUnsafeKeys(value[i], depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (key === "__proto__" || key === "prototype" || key === "constructor") {
      throw new ValidationError({
        subtype: "unsafe_key",
        message: `Unsafe object key "${key}" is not allowed`,
        details: { param: key },
      });
    }
    assertNoUnsafeKeys(record[key], depth + 1);
  }
}

/**
 * Check whether `JSON.stringify(value)` fits within `limit` UTF-8 bytes without allocating
 * a JSON string in the common cases:
 * - O(1) per string via exact `[len + 2, len * 6 + 2]` UTF-8/escape byte interval bounds.
 * - Immediately rejects when the lower bound exceeds `limit`.
 * - Falls back to exact `Buffer.byteLength(JSON.stringify(value))` only when the interval
 *   straddles `limit` (`minBytes <= limit < maxBytes`).
 * Throws `TypeError` on circular refs, BigInt, or top-level non-JSON values.
 */
export function measureJsonBytes(value: unknown, limit: number): number {
  let active: Set<object> | undefined;
  let minBytes = 0;
  let maxBytes = 0;

  function resolveValue(raw: unknown, key: string): unknown {
    let v = raw;
    if (v !== null && (typeof v === "object" || typeof v === "function")) {
      const toJson = (v as { toJSON?: unknown }).toJSON;
      if (typeof toJson === "function") v = Reflect.apply(toJson, v, [key]);
    }
    if (v instanceof Number) return v.valueOf();
    if (v instanceof String) return v.valueOf();
    if (v instanceof Boolean) return v.valueOf();
    return v;
  }

  function addFixed(n: number) {
    minBytes += n;
    maxBytes += n;
  }

  function addString(text: string) {
    const len = text.length;
    minBytes += len + 2;
    maxBytes += len * 6 + 2;
  }

  function walkResolved(v: unknown): boolean {
    if (v === null) {
      addFixed(4);
      return minBytes <= limit;
    }
    const kind = typeof v;
    if (kind === "string") {
      addString(v as string);
      return minBytes <= limit;
    }
    if (kind === "number") {
      addFixed(Number.isFinite(v) ? String(v).length : 4);
      return minBytes <= limit;
    }
    if (kind === "boolean") {
      addFixed(v ? 4 : 5);
      return minBytes <= limit;
    }
    if (kind === "bigint") throw new TypeError("Do not know how to serialize a BigInt");
    const obj = v as object;
    active ??= new Set<object>();
    if (active.has(obj)) throw new TypeError("Converting circular structure to JSON");
    active.add(obj);
    try {
      if (Array.isArray(obj)) {
        addFixed(2);
        if (minBytes > limit) return false;
        for (let i = 0; i < obj.length; i++) {
          if (i > 0) addFixed(1);
          const item = resolveValue(obj[i], String(i));
          const itemKind = typeof item;
          if (itemKind === "undefined" || itemKind === "function" || itemKind === "symbol") {
            addFixed(4);
          } else if (!walkResolved(item)) {
            return false;
          }
          if (minBytes > limit) return false;
        }
        return true;
      }
      addFixed(2);
      if (minBytes > limit) return false;
      let count = 0;
      const record = obj as Record<string, unknown>;
      for (const prop in record) {
        if (!Object.hasOwn(record, prop)) continue;
        const propVal = resolveValue(record[prop], prop);
        const propKind = typeof propVal;
        if (propKind === "undefined" || propKind === "function" || propKind === "symbol") continue;
        if (count > 0) addFixed(1);
        addString(prop);
        addFixed(1);
        if (minBytes > limit || !walkResolved(propVal)) return false;
        count++;
      }
      return true;
    } finally {
      active.delete(obj);
    }
  }

  const top = resolveValue(value, "");
  const topKind = typeof top;
  if (topKind === "undefined" || topKind === "function" || topKind === "symbol") {
    throw new TypeError("Top-level value is not JSON-serializable");
  }
  const withinLower = walkResolved(top);
  if (!withinLower) return minBytes;
  if (maxBytes <= limit) return maxBytes;
  return Buffer.byteLength(JSON.stringify(value));
}
