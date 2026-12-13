import { InternalError, ValidationError } from "../errors/index.js";
import type { HttpMethod } from "../http/types.js";
import type { RemoteHttpBinding, StructuredData } from "./types.js";
import { isPlainRecord } from "./validate.js";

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

export function assertSafeIdempotencyHeader(header: string): void {
  const lower = header.toLowerCase();
  if (!SAFE_IDEMPOTENCY_HEADER.test(header) || FORBIDDEN_HEADERS.has(lower)) {
    throw new InternalError({
      subtype: "invalid_policy",
      message: `Unsafe idempotencyHeader "${header}": must be "Idempotency-Key" or a non-privileged "X-*" header`,
    });
  }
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

export function deriveToolGroup(name: string, explicitGroup?: string): string | undefined {
  if (explicitGroup) return explicitGroup;
  const dot = name.indexOf(".");
  return dot > 0 ? name.slice(0, dot) : undefined;
}

export function isStructuredData(value: unknown): value is StructuredData {
  return value === null || typeof value === "object";
}

/** Strictly validate declarative REST bindings to prevent SSRF, protocol injection, and N-encoded path traversal. */
export function validateRemoteHttpBinding(toolName: string, raw: unknown): RemoteHttpBinding {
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

export function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isSafeRemotePath(path: string): boolean {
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
