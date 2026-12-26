import { hasControlChars } from "../http/encoding.js";
export { hasControlChars };
import { InternalError, ValidationError } from "../errors/index.js";
import type { HttpMethod } from "../http/types.js";
import type {
  RemoteHttpBinding,
  StructuredData,
  ToolDescriptor,
  ToolPolicy,
  WritePolicy,
} from "./types.js";
import { isPlainRecord } from "./json.js";

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
const SAFE_IDEMPOTENCY_HEADER = /^(?:idempotency-key|x-[a-z0-9][a-z0-9-]*)$/i;
const FORBIDDEN_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "x-dry-run",
  "x-ai-kit-channel",
  "x-trace-id",
  "x-catalog-version",
  "x-http-method-override",
  "x-method-override",
  "x-original-url",
  "x-rewrite-url",
]);
export function isInputHeader(name: string) {
  return (
    /^[a-zA-Z0-9-]+$/.test(name) &&
    !FORBIDDEN_HEADERS.has(name.toLowerCase()) &&
    !/^(?:content-length|transfer-encoding|connection|idempotency-key|upgrade|trailer|te)$/i.test(
      name,
    )
  );
}

const ALLOWED_HTTP_METHODS = new Set<HttpMethod>(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const MAX_DECODE_PASSES = 8;

export function assertValidToolName(name: string): void {
  if (typeof name !== "string" || !TOOL_NAME_PATTERN.test(name)) {
    throw new InternalError({
      subtype: "invalid_tool_name",
      message: `Invalid tool name "${typeof name === "string" ? name : typeof name}": use lowercase dot-separated segments like "orders.list"`,
    });
  }
}

function isSafeIdempotencyHeader(header: unknown): boolean {
  return (
    typeof header === "string" &&
    SAFE_IDEMPOTENCY_HEADER.test(header) &&
    !FORBIDDEN_HEADERS.has(header.toLowerCase())
  );
}

export function assertSafeIdempotencyHeader(header: string): void {
  if (!isSafeIdempotencyHeader(header)) {
    throw new InternalError({
      subtype: "invalid_policy",
      message: `Unsafe idempotencyHeader "${header}": must be "Idempotency-Key" or a non-privileged "X-*" header`,
    });
  }
}

const WRITE_FIELDS = new Set<string>([
  "mode",
  "confirmation",
  "idempotency",
  "idempotencyHeader",
  "retryOn401",
  "dryRun",
  "sensitiveFields",
] satisfies (keyof WritePolicy)[]);

/** Policy fields are closed so a typo cannot silently disable a guard. */
export function assertToolPolicy(
  policy: unknown,
  name: string,
  subtype = "invalid_policy",
): asserts policy is ToolPolicy {
  const invalid = (field: string): never => {
    throw new InternalError({
      subtype,
      message: `Invalid policy for tool "${name}" at ${field}`,
      details: { param: field },
    });
  };
  if (
    !isPlainRecord(policy) ||
    !Object.hasOwn(policy, "mode") ||
    (policy.mode !== "read" && policy.mode !== "write")
  )
    return invalid("policy.mode");
  for (const key of Object.getOwnPropertyNames(policy)) {
    // Policies must retain all controls across object spread and JSON serialization.
    const field = Object.getOwnPropertyDescriptor(policy, key)!;
    if (!field.enumerable || !("value" in field)) invalid("policy." + key);
    if (key !== "mode" && (policy.mode === "read" || !WRITE_FIELDS.has(key))) {
      invalid("policy." + key);
    }
  }
  if (policy.mode === "read") return;
  const { confirmation, idempotency, idempotencyHeader, retryOn401, dryRun, sensitiveFields } =
    policy;
  if (confirmation !== undefined && confirmation !== "none" && confirmation !== "required")
    invalid("policy.confirmation");
  if (idempotency !== undefined && idempotency !== "optional" && idempotency !== "required")
    invalid("policy.idempotency");
  if (idempotencyHeader !== undefined && !isSafeIdempotencyHeader(idempotencyHeader))
    invalid("policy.idempotencyHeader");
  if (
    retryOn401 !== undefined &&
    (typeof retryOn401 !== "boolean" || (retryOn401 && idempotency !== "required"))
  )
    invalid("policy.retryOn401");
  if (dryRun !== undefined && typeof dryRun !== "boolean") invalid("policy.dryRun");
  if (sensitiveFields !== undefined) {
    if (!Array.isArray(sensitiveFields)) return invalid("policy.sensitiveFields");
    for (const field of sensitiveFields) {
      if (typeof field !== "string" || !field.startsWith("/") || /~(?![01])/.test(field))
        invalid("policy.sensitiveFields");
    }
  }
}

const verifiedDescriptors = new WeakSet<ToolDescriptor>();

function isFrozenExecutionDescriptor(tool: ToolDescriptor): boolean {
  if (!Object.isFrozen(tool) || !Object.isFrozen(tool.policy)) return false;
  if (tool.policy.mode === "write" && tool.policy.sensitiveFields !== undefined) {
    if (!Object.isFrozen(tool.policy.sensitiveFields)) return false;
  }
  if (tool.http !== undefined && !Object.isFrozen(tool.http)) return false;
  return true;
}

/** Check descriptors supplied directly by JavaScript callers and custom providers. */
export function assertExecutionPolicy(tool: ToolDescriptor): void {
  if (verifiedDescriptors.has(tool)) return;
  assertToolPolicy(tool.policy, tool.name);
  if (tool.http !== undefined) validateRemoteHttpBinding(tool.name, tool.http, tool.policy);
  if (isFrozenExecutionDescriptor(tool)) verifiedDescriptors.add(tool);
}

/** Validate that a caller-supplied HTTP header value (e.g. `idempotencyKey`) contains only printable ASCII without CR/LF/tabs. */
export function assertSafeHeaderValue(value: string, param = "header"): void {
  if (!value.trim()) {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: `${param} must not be empty`,
      details: { param },
    });
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      throw new ValidationError({
        subtype: "invalid_argument",
        message: `${param} must contain only printable ASCII characters`,
        details: { param },
      });
    }
  }
}

export function normalizeIdempotencyKey(key: string): string {
  assertSafeHeaderValue(key, "idempotencyKey");
  return key.trim();
}

export function deriveToolGroup(name: string, explicitGroup?: string): string | undefined {
  if (explicitGroup) return explicitGroup;
  const dot = name.indexOf(".");
  return dot > 0 ? name.slice(0, dot) : undefined;
}

export function isStructuredData(value: unknown): value is StructuredData {
  return value === null || typeof value === "object";
}

/** Strictly validate declarative REST bindings to prevent SSRF, protocol injection, and N-encoded path traversal. */
export function validateRemoteHttpBinding(
  toolName: string,
  raw: unknown,
  policy?: ToolPolicy,
): RemoteHttpBinding {
  if (!isPlainRecord(raw)) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Remote tool "${toolName}" has invalid http binding`,
    });
  }
  const method = raw.method;
  if (typeof method !== "string" || !ALLOWED_HTTP_METHODS.has(method as HttpMethod)) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Remote tool "${toolName}" has unsupported HTTP method "${String(method)}"`,
    });
  }
  if (policy && (method === "GET") !== (policy.mode === "read")) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Remote tool "${toolName}" has a ${method} binding inconsistent with its ${policy.mode} policy`,
    });
  }
  const path = raw.path;
  if (typeof path !== "string" || !isSafeRemotePath(path)) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Remote tool "${toolName}" has unsafe HTTP path "${String(path)}" (must be a clean relative path starting with "/")`,
    });
  }
  if (raw.payload !== undefined && raw.payload !== "query" && raw.payload !== "body") {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Remote tool "${toolName}" has invalid http payload mode "${String(raw.payload)}"`,
    });
  }
  if (method === "GET" && raw.payload === "body") {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Remote tool "${toolName}" must send GET parameters as a query`,
    });
  }
  return {
    method: method as HttpMethod,
    path,
    ...(raw.payload ? { payload: raw.payload } : {}),
  };
}

export function isSafeRemotePath(path: string): boolean {
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("://") ||
    path.includes("\\") ||
    path.includes("?") ||
    path.includes("#") ||
    hasControlChars(path)
  ) {
    return false;
  }
  for (const rawSeg of path.split("/")) {
    if (rawSeg === "." || rawSeg === "..") return false;
    let decoded = rawSeg;
    let converged = false;
    for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
      let next: string;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        return false;
      }
      if (next === decoded) {
        converged = true;
        break;
      }
      decoded = next;
      if (
        decoded === "." ||
        decoded === ".." ||
        decoded.includes("/") ||
        decoded.includes("\\") ||
        decoded.includes("?") ||
        decoded.includes("#") ||
        hasControlChars(decoded)
      ) {
        return false;
      }
    }
    if (!converged) return false;
  }
  return true;
}

export function toKebabCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/_/g, "-")
    .toLowerCase();
}

export function checkReadRetries(retries: number | undefined) {
  if (retries === undefined) return 0;
  if (!Number.isInteger(retries) || retries < 0 || retries > 3) {
    throw new InternalError({
      subtype: "invalid_policy",
      message: "retries must be an integer from 0 to 3",
    });
  }
  return retries;
}
