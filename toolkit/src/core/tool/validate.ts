import type * as z from "zod";
import type { ErrorObject } from "ajv";
import { ValidationError } from "../errors/index.js";
import { assertNoUnsafeKeys, isPlainRecord } from "./json.js";
import type { SchemaNode } from "./schema.js";
import { compileSchema } from "./schema-compiler.js";
import type { JsonSchema } from "./types.js";

function invalidInput(issues: { path: string; message: string }[]) {
  return new ValidationError({
    subtype: "invalid_argument",
    message: issues[0]?.message ?? "Input does not match tool schema",
    details: { param: issues[0]?.path || "input", issues },
  });
}

function issue(error: ErrorObject) {
  const parts = error.instancePath
    .split("/")
    .slice(1)
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
  const extra =
    error.params.missingProperty ??
    error.params.additionalProperty ??
    error.params.unevaluatedProperty ??
    error.propertyName;
  if (typeof extra === "string") parts.push(extra);
  const path =
    parts
      .map((part, i) => (/^\d+$/.test(part) ? "[" + part + "]" : (i ? "." : "") + part))
      .join("") || "input";
  return { path, message: path + " " + (error.message ?? "is invalid") };
}

export async function validateToolInput(
  inputSchema: JsonSchema,
  rawInput: unknown,
  zodSchema?: z.ZodObject,
): Promise<Record<string, unknown>> {
  const value = rawInput === undefined ? {} : rawInput;
  if (!isPlainRecord(value))
    throw invalidInput([{ path: "input", message: "Tool input must be a JSON object" }]);
  assertNoUnsafeKeys(value);
  const validate = compileSchema(inputSchema);
  if (!validate(value)) throw invalidInput((validate.errors ?? []).slice(0, 50).map(issue));
  if (!zodSchema) return value;
  // Zod owns application refinements, defaults and output transformations.
  // A sync probe starts async refinements before throwing. Replaying the parse
  // would run application callbacks twice for every affected batch row.
  const result = await zodSchema.safeParseAsync(value);
  if (result.success) return result.data as Record<string, unknown>;
  throw invalidInput(
    result.error.issues
      .slice(0, 50)
      .map(({ path, message }) => ({ path: path.join(".") || "input", message })),
  );
}

export function matchesJsonSchema(root: JsonSchema, schema: SchemaNode, value: unknown): boolean {
  return compileSchema(root, schema)(value) === true;
}
