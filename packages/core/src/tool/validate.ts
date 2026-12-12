import type * as z from "zod";
import { ValidationError } from "../errors/index.js";
import type { JsonSchema } from "./types.js";

const DEFAULT_MAX_JSON_BYTES = 1024 * 1024;
const MAX_ISSUES = 50;
const MAX_DEPTH = 64;
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Fast, safe JSON parsing using native JSON.parse + byte limit + prototype pollution guard. */
export function parseSafeJson(raw: string, maxBytes = DEFAULT_MAX_JSON_BYTES): unknown {
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes > maxBytes) {
    throw new ValidationError({
      subtype: "payload_too_large",
      message: `JSON payload exceeds ${maxBytes} bytes`,
      details: { param: "input" },
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new ValidationError({
      subtype: "invalid_json",
      message: "Input is not valid JSON",
      details: { param: "input" },
      cause,
    });
  }
  assertNoUnsafeKeys(parsed);
  return parsed;
}

function assertNoUnsafeKeys(value: unknown, depth = 0): void {
  if (depth > MAX_DEPTH) {
    throw new ValidationError({
      subtype: "payload_too_deep",
      message: `JSON payload exceeds maximum nesting depth (${MAX_DEPTH})`,
      details: { param: "input" },
    });
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoUnsafeKeys(item, depth + 1);
    return;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(key)) {
      throw new ValidationError({
        subtype: "unsafe_key",
        message: `Unsafe object key "${key}" is not allowed`,
        details: { param: key },
      });
    }
    assertNoUnsafeKeys((value as Record<string, unknown>)[key], depth + 1);
  }
}

export async function validateToolInput(
  inputSchema: JsonSchema,
  rawInput: unknown,
  zodSchema?: z.ZodObject,
): Promise<Record<string, unknown>> {
  const value = rawInput === undefined ? {} : rawInput;
  if (!isPlainRecord(value)) {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: "Tool input must be a JSON object",
      details: { param: "input" },
    });
  }
  assertNoUnsafeKeys(value);

  if (zodSchema) {
    // Call method directly on the schema instance so dual Zod v4 instances stay compatible.
    const result = await zodSchema.safeParseAsync(value);
    if (result.success) return result.data as Record<string, unknown>;
    const issues = result.error.issues.slice(0, MAX_ISSUES).map((issue) => ({
      path: issue.path.length === 0 ? "input" : issue.path.map(String).join("."),
      message: issue.message,
    }));
    throw new ValidationError({
      subtype: "invalid_argument",
      message: issues[0]?.message ?? "Input does not match tool schema",
      details: { param: issues[0]?.path ?? "input", issues },
    });
  }

  const issues: Array<{ path: string; message: string }> = [];
  validateJsonSchemaNode(inputSchema, inputSchema, value, "", issues, 0);
  if (issues.length > 0) {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: issues[0]?.message ?? "Input does not match tool schema",
      details: { param: issues[0]?.path || "input", issues },
    });
  }
  return value;
}

function resolveRef(root: JsonSchema, ref: string): JsonSchema | null {
  if (!ref.startsWith("#/")) return null;
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cursor: unknown = root;
  for (const part of parts) {
    if (!isPlainRecord(cursor) || !Object.hasOwn(cursor, part)) return null;
    cursor = cursor[part];
  }
  return isPlainRecord(cursor) ? cursor : null;
}

function validateJsonSchemaNode(
  root: JsonSchema,
  schema: JsonSchema,
  value: unknown,
  path: string,
  issues: Array<{ path: string; message: string }>,
  depth: number,
): void {
  if (issues.length >= MAX_ISSUES || depth > MAX_DEPTH) return;
  const label = path || "input";

  if (typeof schema.$ref === "string") {
    const target = resolveRef(root, schema.$ref);
    if (target) validateJsonSchemaNode(root, target, value, path, issues, depth + 1);
    return;
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      if (issues.length >= MAX_ISSUES) return;
      if (isPlainRecord(branch)) {
        validateJsonSchemaNode(root, branch, value, path, issues, depth + 1);
      }
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some((branch) => {
      if (!isPlainRecord(branch)) return false;
      const sub: Array<{ path: string; message: string }> = [];
      validateJsonSchemaNode(root, branch, value, path, sub, depth + 1);
      return sub.length === 0;
    });
    if (!matched) {
      issues.push({ path: label, message: `${label} does not match any allowed schema variant` });
      return;
    }
  }

  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    for (const branch of schema.oneOf) {
      if (!isPlainRecord(branch)) continue;
      const sub: Array<{ path: string; message: string }> = [];
      validateJsonSchemaNode(root, branch, value, path, sub, depth + 1);
      if (sub.length === 0) matches++;
    }
    if (matches !== 1) {
      issues.push({ path: label, message: `${label} must match exactly one schema variant` });
      return;
    }
  }

  if (Object.hasOwn(schema, "const") && !Object.is(value, schema.const)) {
    issues.push({ path: label, message: `${label} must equal ${JSON.stringify(schema.const)}` });
    return;
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    issues.push({ path: label, message: `${label} must be one of ${schema.enum.join(", ")}` });
    return;
  }

  const expectedTypes = directTypes(schema);
  if (expectedTypes.length > 0 && !expectedTypes.some((t) => matchesJsonType(t, value))) {
    issues.push({ path: label, message: `${label} expected ${expectedTypes.join(" | ")}` });
    return;
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      issues.push({
        path: label,
        message: `${label} must have at least ${schema.minLength} chars`,
      });
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      issues.push({ path: label, message: `${label} must have at most ${schema.maxLength} chars` });
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          issues.push({
            path: label,
            message: `${label} does not match pattern ${schema.pattern}`,
          });
        }
      } catch {
        // Ignore invalid server regex patterns rather than crashing the client.
      }
    }
    return;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      issues.push({ path: label, message: `${label} must be a finite number` });
      return;
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      issues.push({ path: label, message: `${label} must be >= ${schema.minimum}` });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      issues.push({ path: label, message: `${label} must be <= ${schema.maximum}` });
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      issues.push({ path: label, message: `${label} must be > ${schema.exclusiveMinimum}` });
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      issues.push({ path: label, message: `${label} must be < ${schema.exclusiveMaximum}` });
    }
    return;
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      issues.push({ path: label, message: `${label} must have at least ${schema.minItems} items` });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      issues.push({ path: label, message: `${label} must have at most ${schema.maxItems} items` });
    }
    if (isPlainRecord(schema.items)) {
      for (let i = 0; i < value.length && issues.length < MAX_ISSUES; i++) {
        validateJsonSchemaNode(root, schema.items, value[i], `${label}[${i}]`, issues, depth + 1);
      }
    }
    return;
  }

  if (isPlainRecord(value)) {
    const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
    const properties = isPlainRecord(schema.properties) ? schema.properties : {};

    for (const key of required) {
      if (issues.length >= MAX_ISSUES) return;
      if (!Object.hasOwn(value, key) || value[key] === undefined) {
        const fieldPath = path ? `${path}.${key}` : key;
        issues.push({ path: fieldPath, message: `Missing required field "${fieldPath}"` });
      }
    }

    for (const [key, entry] of Object.entries(value)) {
      if (issues.length >= MAX_ISSUES) return;
      if (entry === undefined) continue;
      const fieldPath = path ? `${path}.${key}` : key;
      const propSchema = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (isPlainRecord(propSchema)) {
        validateJsonSchemaNode(root, propSchema, entry, fieldPath, issues, depth + 1);
      } else if (schema.additionalProperties === false) {
        issues.push({ path: fieldPath, message: `Unknown field "${fieldPath}"` });
      } else if (isPlainRecord(schema.additionalProperties)) {
        validateJsonSchemaNode(
          root,
          schema.additionalProperties,
          entry,
          fieldPath,
          issues,
          depth + 1,
        );
      }
    }
  }
}

function directTypes(schema: JsonSchema): string[] {
  if (typeof schema.type === "string") return [schema.type];
  if (Array.isArray(schema.type)) {
    return schema.type.filter((t): t is string => typeof t === "string");
  }
  return [];
}

function matchesJsonType(type: string, value: unknown): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainRecord(value);
    default:
      return true;
  }
}
