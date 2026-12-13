export type ErrorCategory =
  | "validation"
  | "authentication"
  | "authorization"
  | "network"
  | "api"
  | "policy"
  | "confirmation"
  | "internal";

export interface ErrorDetails {
  param?: string;
  issues?: ReadonlyArray<{ path: string; message: string }>;
  missingScopes?: readonly string[];
  catalogOutdated?: boolean;
  [key: string]: unknown;
}

export interface ErrorInput {
  subtype: string;
  message: string;
  code?: number;
  hint?: string;
  retryable?: boolean;
  details?: ErrorDetails;
  cause?: unknown;
}

export interface SerializedError {
  type: ErrorCategory;
  subtype: string;
  message: string;
  code?: number;
  hint?: string;
  retryable?: boolean;
  details?: ErrorDetails;
}

export class AiKitError extends Error {
  readonly category: ErrorCategory;
  readonly subtype: string;
  readonly code?: number;
  readonly hint?: string;
  readonly retryable?: boolean;
  readonly details?: ErrorDetails;

  constructor(category: ErrorCategory, input: ErrorInput) {
    super(input.message, input.cause !== undefined ? { cause: input.cause } : undefined);
    this.name = new.target.name;
    this.category = category;
    this.subtype = input.subtype;
    if (input.code !== undefined) this.code = input.code;
    if (input.hint !== undefined) this.hint = input.hint;
    if (input.retryable !== undefined) this.retryable = input.retryable;
    if (input.details !== undefined) this.details = input.details;
  }

  toJSON(): SerializedError {
    return serializeError(this);
  }
}

export class ValidationError extends AiKitError {
  constructor(input: ErrorInput) {
    super("validation", input);
  }
}

export class AuthenticationError extends AiKitError {
  constructor(input: ErrorInput) {
    super("authentication", input);
  }
}

export class AuthorizationError extends AiKitError {
  constructor(input: ErrorInput) {
    super("authorization", input);
  }
}

export class NetworkError extends AiKitError {
  constructor(input: ErrorInput) {
    super("network", input);
  }
}

export class ApiError extends AiKitError {
  constructor(input: ErrorInput) {
    super("api", input);
  }
}

export class PolicyError extends AiKitError {
  constructor(input: ErrorInput) {
    super("policy", input);
  }
}

export class ConfirmationRequiredError extends AiKitError {
  constructor(input: ErrorInput) {
    super("confirmation", input);
  }
}

export class InternalError extends AiKitError {
  constructor(input: ErrorInput) {
    super("internal", input);
  }
}

/** Deterministic CLI exit codes by error category so agents can branch reliably. */
export function exitCodeOf(category: ErrorCategory): number {
  switch (category) {
    case "api":
      return 1;
    case "validation":
      return 2;
    case "authentication":
    case "authorization":
      return 3;
    case "network":
      return 4;
    case "internal":
      return 5;
    case "policy":
      return 6;
    case "confirmation":
      return 10;
  }
}

export function toAiKitError(error: unknown): AiKitError {
  if (error instanceof AiKitError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new InternalError({
    subtype: "unknown",
    message: message || "Unexpected internal error",
    cause: error,
  });
}

export function serializeError(error: AiKitError): SerializedError {
  const out: SerializedError = {
    type: error.category,
    subtype: error.subtype,
    message: error.message,
  };
  if (error.code !== undefined) out.code = error.code;
  if (error.hint !== undefined) out.hint = error.hint;
  if (error.retryable !== undefined) out.retryable = error.retryable;
  if (error.details !== undefined) out.details = error.details;
  return out;
}
