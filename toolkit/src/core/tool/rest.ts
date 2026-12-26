import { prepareBody } from "../http/body.js";
import { ValidationError } from "../errors/index.js";
import {
  encodeFields,
  pathValue,
  type FieldEncodings,
  type PathEncoding,
} from "../http/encoding.js";
import { assertSafeHeaderValue, isStructuredData } from "./contract.js";
import { encodeBody, type BodyEncoding } from "./rest-body.js";
import { redactSensitive } from "./redact.js";
import type { RemoteHttpBinding, ToolExecutionContext, ToolOutput } from "./types.js";

interface RestEncoding {
  path?: Readonly<Record<string, PathEncoding>>;
  query?: FieldEncodings;
  body?: BodyEncoding;
  headerExplode?: Readonly<Record<string, boolean>>;
}

export interface RestBinding extends RemoteHttpBinding {
  /** Additional query fields when the other non-path fields form a JSON body. */
  query?: readonly string[];
  /** Input field names mapped to non-privileged request headers. */
  headerFields?: Readonly<Record<string, string>>;
  /** Send just this field as the body and put other non-path fields in the query. */
  bodyField?: string;
  encoding?: RestEncoding;
}

const PLACEHOLDER = /\{([a-zA-Z0-9_.-]+)\}/g;

export function pathParameters(path: string): string[] {
  if (/[{}]/.test(path.replace(PLACEHOLDER, ""))) {
    throw new ValidationError({
      subtype: "invalid_path_template",
      message: "Invalid path parameter template",
    });
  }
  return [...path.matchAll(PLACEHOLDER)].map((match) => match[1]!);
}

export function invocationHeaders(ctx: ToolExecutionContext): Record<string, string> {
  return { "x-trace-id": ctx.traceId, "x-ai-kit-channel": ctx.channel };
}

/** Build exactly the same request shape for a gateway binding and a local HTTP operation.
 * Validate the original arguments before rendering the redacted preview. */
export function prepareRest(
  name: string,
  binding: RestBinding,
  input: Record<string, unknown>,
  sensitive?: readonly string[],
  maxRequestBytes?: number,
) {
  const { method, bodyField } = binding;
  const consumed = new Set<string>();
  const path = binding.path.replace(PLACEHOLDER, (_, key: string) => {
    consumed.add(key);
    const value = Object.hasOwn(input, key) ? input[key] : undefined;
    if (value === undefined || value === null) {
      throw new ValidationError({
        subtype: "missing_path_param",
        message: `Missing required path parameter "${key}" for tool "${name}"`,
        details: { param: key },
      });
    }
    const styles = binding.encoding?.path;
    const encoded = pathValue(
      key,
      value,
      styles && Object.hasOwn(styles, key) ? styles[key] : undefined,
    );
    // Redaction clones objects even when only an unrelated field was masked.
    const masked = sensitive?.some(
      (pointer) => pointer === "/" + key || pointer.startsWith("/" + key + "/"),
    );
    return masked ? "[REDACTED]" : encoded;
  });

  const queryOnly =
    (binding.payload ?? (method === "GET" || method === "DELETE" ? "query" : "body")) === "query";
  function partition(visible: Record<string, unknown>) {
    const query: Record<string, unknown> = Object.create(null);
    const headers: Record<string, string> = Object.create(null);
    const body: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(visible)) {
      if (consumed.has(key) || key === bodyField) continue;
      if (binding.headerFields && Object.hasOwn(binding.headerFields, key)) {
        if (value == null) continue;
        const text = Array.isArray(value)
          ? value.join(",")
          : typeof value === "object"
            ? Object.entries(value)
                .map(
                  ([k, v]) => k + (binding.encoding?.headerExplode?.[key] ? "=" : ",") + String(v),
                )
                .join(",")
            : String(value);
        assertSafeHeaderValue(text, key);
        headers[binding.headerFields[key]!] = text;
        continue;
      }
      const target = queryOnly || bodyField || binding.query?.includes(key) ? query : body;
      target[key] = value;
    }
    const payload = bodyField
      ? Object.hasOwn(visible, bodyField)
        ? visible[bodyField]
        : undefined
      : queryOnly
        ? undefined
        : body;
    return {
      method,
      path,
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(queryOnly || Object.keys(query).length ? { query } : {}),
      ...(payload === undefined ? {} : { body: payload }),
    };
  }
  const request = partition(input);
  if (sensitive === undefined) return request;
  // Check the original values before replacing sensitive fields with display text.
  if (request.query && binding.encoding?.query) encodeFields(request.query, binding.encoding.query);
  prepareBody(encodeBody(request.body, binding.encoding?.body, "preview"), {}, maxRequestBytes);
  return sensitive.length
    ? partition(redactSensitive(input, sensitive) as Record<string, unknown>)
    : request;
}

export function restOutput(payload: unknown): ToolOutput {
  if (payload === undefined) return { data: null };
  return { data: isStructuredData(payload) ? payload : { value: payload } };
}
