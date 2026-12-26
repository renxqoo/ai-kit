import { uploadFile } from "../core/tool/file-upload.js";
import { isUploadSchema } from "../core/tool/upload.js";
import { ValidationError } from "../core/errors/index.js";
import {
  isPlainRecord,
  matchesJsonSchema,
  parseSafeJson,
  schemasAtValue,
  type JsonSchema,
} from "../core/tool/contract-entry.js";
import { cliInputLimit } from "./input.js";
import type { FlagSchema } from "./fields.js";

export function assignCoercedOption(
  target: Record<string, unknown>,
  name: string,
  raw: string,
  schema: FlagSchema,
  label: string,
): void {
  // Manual continuation must deliver the same opaque string as --all.
  if (schema.opaqueCursor && matchesJsonSchema(schema.root, schema.schema, raw)) {
    target[name] = raw;
    return;
  }
  if (schema.itemAt) {
    const list = (target[name] as unknown[] | undefined) ?? [];
    const items = schema.itemAt(list.length);
    list.push(coerceForSchema(raw, items, label));
    target[name] = list;
    return;
  }
  target[name] = coerceForSchema(raw, schema, label);
}

// The nested body of a mixed operation is one CLI flag. Only its declared
// upload properties accept @path. JSON supplied to --input remains pure data.
function expandUploadFlags(value: Record<string, unknown>, root: JsonSchema, schema: JsonSchema) {
  for (const node of schemasAtValue(root, schema)) {
    if (!isPlainRecord(node.properties)) continue;
    for (const [key, rule] of Object.entries(node.properties)) {
      if (!isPlainRecord(rule) || !Object.hasOwn(value, key)) continue;
      const field = value[key];
      const expand = (v: unknown) =>
        typeof v === "string" && v.startsWith("@") ? uploadFile(v.slice(1)) : v;
      if (isUploadSchema(rule)) value[key] = expand(field);
      else if (Array.isArray(field)) {
        for (const part of schemasAtValue(root, rule)) {
          if (isPlainRecord(part.items) && isUploadSchema(part.items)) {
            value[key] = field.map(expand);
            break;
          }
        }
      }
    }
  }
}

function coerceForSchema(
  raw: string,
  { types, root, schema, upload }: FlagSchema,
  label: string,
): unknown {
  if (upload && raw.startsWith("@")) return uploadFile(raw.slice(1));
  const allowsString = types.includes("string");
  // A valid string ID must not lose leading zeros or integer precision.
  if (allowsString && types.length > 1 && /^[+-]?\d+$/.test(raw)) {
    const num = Number(raw);
    if (
      (!Number.isSafeInteger(num) || String(num) !== raw) &&
      matchesJsonSchema(root, schema, raw)
    ) {
      return raw;
    }
  }
  let firstError: unknown;
  let firstValue: unknown;
  for (const kind of types) {
    if (kind === "string") continue;
    let value: unknown;
    try {
      // Keep mixed-case string literals intact when the field also accepts text.
      const token = kind === "boolean" && !allowsString ? raw.toLowerCase() : raw;
      value = coerceScalar(token, kind, label);
    } catch (err) {
      firstError ??= err;
      continue;
    }
    if (isPlainRecord(value)) expandUploadFlags(value, root, schema);
    if (types.length === 1 || matchesJsonSchema(root, schema, value)) return value;
    firstValue ??= value;
  }
  if (types.length === 0 || allowsString) return raw;
  // Leave final constraint diagnostics to the runtime for syntactically valid input.
  if (firstValue !== undefined) return firstValue;
  throw firstError;
}

function coerceScalar(raw: string, kind: string, label: string): unknown {
  if (kind === "boolean") return parseBool(raw, label);
  if (kind === "number" || kind === "integer") {
    if (raw.trim() === "") {
      throw new ValidationError({
        subtype: "invalid_number",
        message: `${label} must be a valid number`,
        details: { param: label },
      });
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || (kind === "integer" && !Number.isSafeInteger(num))) {
      throw new ValidationError({
        subtype: "invalid_number",
        message: `${label} must be a ${kind === "integer" ? "safe integer" : "finite number"}`,
        details: { param: label },
      });
    }
    return num;
  }
  if (kind === "object") {
    const parsed = parseSafeJson(raw, cliInputLimit());
    if (!isPlainRecord(parsed)) {
      throw new ValidationError({
        subtype: "invalid_json",
        message: `${label} must be a JSON object`,
        details: { param: label },
      });
    }
    return parsed;
  }
  if (kind === "array") {
    const parsed = parseSafeJson(raw, cliInputLimit());
    if (!Array.isArray(parsed)) {
      throw new ValidationError({
        subtype: "invalid_json",
        message: `${label} must be a JSON array`,
        details: { param: label },
      });
    }
    return parsed;
  }
  return raw;
}

export function parseBool(value: string, label: string): boolean {
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new ValidationError({
    subtype: "invalid_boolean",
    message: `${label} must be true, false, 1, or 0`,
    details: { param: label },
  });
}
