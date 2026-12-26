import { encodeFormComponent, encodeFields, type FieldEncodings } from "./encoding.js";
export { encodeFormComponent };
import { prepareBody } from "./body.js";
import { ValidationError } from "../errors/index.js";
import type { ToolHttpRequest } from "./types.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

export function validateTimeoutMs(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new ValidationError({
      subtype: "invalid_timeout",
      message: `timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`,
      details: { param: "timeoutMs" },
    });
  }
}

/** RFC 6749 §2.3.1 Basic Auth header (form-encodes each credential component before joining with ':'). */
export function encodeBasicAuth(clientId: string, clientSecret: string): string {
  const encId = encodeFormComponent(clientId);
  const encSecret = encodeFormComponent(clientSecret);
  return `Basic ${Buffer.from(`${encId}:${encSecret}`).toString("base64")}`;
}

export function joinUrl(baseUrl: string | undefined, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  if (!baseUrl) {
    throw new ValidationError({
      subtype: "missing_base_url",
      message: `Relative path "${path}" requires a baseUrl`,
    });
  }
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

export function appendQuery(
  url: string,
  query?: Record<string, unknown>,
  encoding?: FieldEncodings,
): string {
  if (!query) return url;
  const encoded = encodeFields(query, encoding);
  if (!encoded) return url;
  const hashIndex = url.indexOf("#");
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
  const sep = base.includes("?") ? (/[?&]$/.test(base) ? "" : "&") : "?";
  return `${base}${sep}${encoded}${hash}`;
}

export function mergeHeaders(
  ...groups: Array<Record<string, string> | undefined>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const group of groups) {
    if (!group) continue;
    for (const [key, value] of Object.entries(group)) {
      result[key.toLowerCase()] = value;
    }
  }
  return result;
}

export function prepareRequest(
  req: ToolHttpRequest,
  baseUrl?: string,
  defaults?: Record<string, string>,
  maxRequestBytes?: number,
): { url: string; headers: Record<string, string>; body: RequestInit["body"] } {
  const headers = mergeHeaders(defaults, req.headers);
  const body = req.method === "GET" ? undefined : prepareBody(req.body, headers, maxRequestBytes);
  const url = appendQuery(joinUrl(baseUrl, req.path), req.query, req.queryEncoding);

  return { url, headers, body };
}
