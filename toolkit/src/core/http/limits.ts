import { ValidationError } from "../errors/index.js";

export function positiveLimit(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new ValidationError({
      subtype: "invalid_argument",
      message: name + " must be a positive safe integer",
      details: { param: name },
    });
  return value;
}

/** No waiting queue. The owner holds its slot until the work actually finishes. */
export function createCapacity(limit: number, name: string) {
  positiveLimit(limit, name);
  let active = 0;
  return function acquire() {
    if (active >= limit) return;
    active++;
    return () => {
      active--;
    };
  };
}

export function checkBytes(bytes: number, limit: number, param: string) {
  if (bytes > limit)
    throw new ValidationError({
      subtype: "payload_too_large",
      code: 413,
      retryable: false,
      message: param + " exceeds " + limit + " bytes",
      details: { param, limit, bytes },
    });
}
