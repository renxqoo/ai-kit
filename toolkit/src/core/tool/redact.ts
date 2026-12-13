const UNSAFE_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;

/** Return a defensive clone with sensitive JSON Pointer paths masked as `[REDACTED]`. */
export function redactSensitive(value: unknown, pointers: readonly string[] = []): unknown {
  if (pointers.length === 0) return value;
  const clone = safeClone(value);

  for (const pointer of pointers) {
    if (pointer === "") return "[REDACTED]";
    if (!pointer.startsWith("/")) continue;
    const segments = pointer
      .slice(1)
      .split("/")
      .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
    if (segments.some((s) => UNSAFE_SEGMENTS.has(s))) continue;

    let cursor: unknown = clone;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      cursor = stepInto(cursor, seg);
      if (cursor === undefined) break;
    }

    const leaf = segments.at(-1);
    if (leaf === undefined || !cursor || typeof cursor !== "object") continue;

    if (Array.isArray(cursor)) {
      if (ARRAY_INDEX.test(leaf)) {
        const idx = Number(leaf);
        if (idx < cursor.length) cursor[idx] = "[REDACTED]";
      }
    } else if (Object.hasOwn(cursor, leaf)) {
      (cursor as Record<string, unknown>)[leaf] = "[REDACTED]";
    }
  }
  return clone;
}

function stepInto(container: unknown, segment: string): unknown {
  if (!container || typeof container !== "object") return undefined;
  if (Array.isArray(container)) {
    if (!ARRAY_INDEX.test(segment)) return undefined;
    const idx = Number(segment);
    return idx < container.length ? container[idx] : undefined;
  }
  return Object.hasOwn(container, segment)
    ? (container as Record<string, unknown>)[segment]
    : undefined;
}

function safeClone(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== "object") return value;
  try {
    return structuredClone(value);
  } catch {
    if (ancestors.has(value)) return "[Circular]";
    ancestors.add(value);
    try {
      if (Array.isArray(value)) return value.map((item) => safeClone(item, ancestors));
      const copy: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (UNSAFE_SEGMENTS.has(key)) continue;
        Object.defineProperty(copy, key, {
          value: typeof entry === "function" ? "[Function]" : safeClone(entry, ancestors),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return copy;
    } finally {
      ancestors.delete(value);
    }
  }
}
