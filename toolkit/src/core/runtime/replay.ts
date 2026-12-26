import { ValidationError } from "../errors/index.js";
import { isPlainRecord } from "../tool/json.js";
import { copyLocalUpload } from "../tool/upload.js";

/** Preserve aliases and cycles within an attempt while isolating separate attempts. */
export function cloneReplayInput(input: Record<string, unknown>) {
  const seen = new WeakSet<object>();
  function restore(original: unknown, copy: unknown) {
    if (
      !original ||
      typeof original !== "object" ||
      !copy ||
      typeof copy !== "object" ||
      seen.has(copy)
    )
      return;
    seen.add(copy);
    if (
      typeof SharedArrayBuffer !== "undefined" &&
      (copy instanceof SharedArrayBuffer ||
        (ArrayBuffer.isView(copy) && copy.buffer instanceof SharedArrayBuffer))
    )
      throw new Error("Replay cannot isolate shared memory");

    // structuredClone copies Buffer bytes into a plain Uint8Array. Restore
    // the standard prototype on the private view, keeping shared views intact.
    if (Buffer.isBuffer(original) && copy instanceof Uint8Array)
      Object.setPrototypeOf(copy, Buffer.prototype);
    if (Object.getPrototypeOf(original) === null) Object.setPrototypeOf(copy, null);
    if (Object.getPrototypeOf(original) !== Object.getPrototypeOf(copy))
      throw new Error("Replay would lose the input prototype");

    if (original instanceof Map && copy instanceof Map) {
      const iterator = original.entries();
      for (const [key, item] of copy) {
        const [sourceKey, sourceItem] = iterator.next().value!;
        restore(sourceKey, key);
        restore(sourceItem, item);
      }
    } else if (original instanceof Set && copy instanceof Set) {
      const iterator = original.values();
      for (const item of copy) restore(iterator.next().value, item);
    } else if (Array.isArray(copy) || isPlainRecord(copy)) {
      copyLocalUpload(original, copy);
      for (const [key, item] of Object.entries(copy)) {
        if (!item || typeof item !== "object") continue;
        // Reading an accessor again could return a different object. Its
        // original type and backing memory cannot be recovered from the clone.
        const source = Object.getOwnPropertyDescriptor(original, key);
        if (!source || !("value" in source)) throw new Error("Unstable replay property");
        restore(source.value, item);
      }
    }
  }
  try {
    const copy = structuredClone(input);
    restore(input, copy);
    return copy;
  } catch {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: "A replayable write requires independently cloneable input that preserves its types",
      details: { param: "input" },
    });
  }
}
