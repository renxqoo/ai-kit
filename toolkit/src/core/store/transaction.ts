import { InternalError } from "../errors/index.js";
import type { StoreTransaction } from "./types.js";

/** JSON persistence must never silently replace an invalid number with null. */
export function encodeStoreDocument(value: unknown, space?: number): string {
  try {
    return JSON.stringify(
      value,
      (_key, item: unknown) => {
        if (typeof item === "number" && !Number.isFinite(item))
          throw new TypeError("Expected a finite number");
        return item;
      },
      space,
    );
  } catch (cause) {
    throw new InternalError({
      subtype: "store_write_failed",
      message: "Failed to encode local state as JSON",
      cause,
    });
  }
}

/** Run under the backend's per-key lock. Only successful operations publish staged changes. */
export async function runTransaction<TResult, TDoc>(
  operation: (tx: StoreTransaction<TDoc>) => Promise<TResult> | TResult,
  load: () => TDoc | null,
  commit: (value: TDoc | null) => void | Promise<void>,
): Promise<TResult> {
  // undefined means unread. A staged deletion must stay distinguishable from that state.
  let current: TDoc | null | undefined;
  let dirty = false;
  let active = true;

  function assertActive() {
    if (!active) {
      throw new InternalError({
        subtype: "transaction_closed",
        message: "Store transaction is already closed",
      });
    }
  }

  function write(value: TDoc | null) {
    assertActive();
    current = value == null ? null : structuredClone(value);
    dirty = true;
  }

  let result: TResult | Promise<TResult>;
  try {
    const pending = operation({
      read() {
        assertActive();
        if (current === undefined) current = load();
        return structuredClone(current);
      },
      write,
      clear: () => write(null),
    });
    // Awaiting a plain value would let detached microtasks edit the staged
    // document after the synchronous callback returned.
    result =
      pending != null && typeof (pending as Promise<TResult>).then === "function"
        ? await pending
        : pending;
  } finally {
    active = false;
  }
  if (dirty) await commit(current ?? null);
  return result;
}
