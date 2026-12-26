import { createHash } from "node:crypto";
import { PolicyError, ValidationError } from "../errors/index.js";
import type { TransactionalStore } from "../store/types.js";
import { snapshotOutput } from "./output.js";
import { normalizeIdempotencyKey } from "../tool/contract.js";
import type { StructuredData } from "../tool/types.js";

export interface IdempotencyOptions {
  store: TransactionalStore;
  /** Stable isolation boundary, e.g. [tenant, subject, operation, resource]. */
  scope: readonly string[];
  key: string;
  /** Stable encoding of all parameters that affect this operation. Only its hash is stored. */
  fingerprint: string;
  /** Most recent successful receipts kept per scope. Defaults to 100. */
  capacity?: number;
  signal?: AbortSignal;
}

// Receipts expose the materialized JSON shape on both the first call and replay.
type ReceiptData<T> = T extends { toJSON(key: string): infer Encoded }
  ? Encoded
  : T extends object
    ? { [Key in keyof T]: ReceiptData<T[Key]> }
    : T;

type Receipt<T> = { key: string; fingerprint: string; data: ReceiptData<T> };
type ReceiptResult<T> = { data: ReceiptData<T>; replayed: boolean };

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Serialize cooperating writers and replay successful JSON receipts within a scope.
 * Authorize before calling. The store cannot atomically commit an external side effect.
 */
export async function runIdempotent<T extends StructuredData>(
  options: IdempotencyOptions,
  operation: () => T | Promise<T>,
): Promise<ReceiptResult<T>> {
  const { store, capacity = 100, signal } = options;
  // Materialize sparse slots as undefined before checking every component.
  const scope = Array.isArray(options.scope) ? [...options.scope] : [];
  if (
    !scope.length ||
    !scope.every((s) => typeof s === "string" && s.trim()) ||
    typeof options.key !== "string" ||
    typeof options.fingerprint !== "string" ||
    !options.fingerprint ||
    !Number.isSafeInteger(capacity) ||
    capacity < 1
  ) {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: "Expected a non-empty scope, key, fingerprint and positive capacity",
    });
  }
  const key = digest(normalizeIdempotencyKey(options.key));
  const fingerprint = digest(JSON.stringify(options.fingerprint));
  const bucket = "receipts:v1:" + digest(JSON.stringify(scope));
  return store.transact<ReceiptResult<T>, Receipt<T>[]>(
    bucket,
    async (tx) => {
      const receipts = tx.read() ?? [];
      const existing = receipts.find((entry) => entry.key === key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new PolicyError({
            subtype: "idempotency_conflict",
            message: "The key was used with a different request in this scope",
          });
        }
        return { data: existing.data, replayed: true };
      }
      // Memory and persistent backends must commit the same representation
      // that the first caller sees, before any external reference can change it.
      const data = snapshotOutput(undefined, { data: await operation() }, true)
        .data as ReceiptData<T>;
      tx.write([{ key, fingerprint, data }, ...receipts.slice(0, capacity - 1)]);
      return { data, replayed: false };
    },
    { signal },
  );
}
