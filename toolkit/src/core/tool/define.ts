import * as z from "zod";
import type { ExecutionLimit } from "./deadline.js";
import { InternalError } from "../errors/index.js";
import { localDescriptor, type LocalToolFields } from "./local.js";
import type {
  JsonSchema,
  LocalToolHandler,
  RegisteredLocalTool,
  StructuredData,
  ToolPolicy,
} from "./types.js";

export interface DefineToolOptions<
  Schema extends z.ZodObject | undefined = undefined,
  Output extends StructuredData = StructuredData,
> extends LocalToolFields {
  input?: Schema;
  positionalArgs?: Schema extends z.ZodObject
    ? readonly Extract<keyof z.input<Schema>, string>[]
    : never;
  policy?: ToolPolicy;
  /** Bound the handler, including HTTP requests and credential refresh. */
  executionLimit?: (
    input: Schema extends z.ZodObject ? z.output<Schema> : Record<string, never>,
  ) => ExecutionLimit;
  dryRunPreview?: LocalToolHandler<
    Schema extends z.ZodObject ? z.output<Schema> : Record<string, never>,
    StructuredData
  >;
  run: LocalToolHandler<
    Schema extends z.ZodObject ? z.output<Schema> : Record<string, never>,
    Output
  >;
}

const EMPTY_OBJECT_SCHEMA: JsonSchema = Object.freeze({
  type: "object",
  properties: {},
  additionalProperties: false,
});

// Zod emits both a pattern and a format for some string types. The pattern
// is portable, while the format may be Zod-specific or use a different grammar.
const patternFormats = new Set([
  "base64",
  "base64url",
  "cuid",
  "cuid2",
  "nanoid",
  "ulid",
  "xid",
  "ksuid",
  "emoji",
  "e164",
  "cidrv4",
  "cidrv6",
  "mac",
  "hex",
  "duration",
]);

export function compileToolInput(name: string, input?: z.ZodObject): JsonSchema {
  if (input !== undefined && !(input instanceof z.ZodObject)) {
    throw new InternalError({
      subtype: "invalid_schema",
      message: `defineTool(${name}): input must be a Zod v4 object schema`,
    });
  }

  if (!input) return EMPTY_OBJECT_SCHEMA;
  return z.toJSONSchema(input, {
    io: "input",
    override({ zodSchema, jsonSchema }) {
      if (
        typeof jsonSchema.pattern === "string" &&
        typeof jsonSchema.format === "string" &&
        "format" in zodSchema &&
        zodSchema.format === jsonSchema.format &&
        patternFormats.has(jsonSchema.format)
      ) {
        delete jsonSchema.format;
      }
      // A coerced number accepts decimal text too. Zod applies integer and
      // range constraints after conversion. Plain number declarations stay strict.
      if (
        zodSchema instanceof z.ZodNumber &&
        zodSchema.def.coerce &&
        (jsonSchema.type === "number" || jsonSchema.type === "integer")
      ) {
        jsonSchema.type = [jsonSchema.type, "string"];
        jsonSchema.pattern = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.source;
      }
    },
  }) as JsonSchema;
}

/** Define a strongly-typed local tool. Its Zod schema compiles once to standard JSON Schema. */
export function defineTool<
  Schema extends z.ZodObject | undefined = undefined,
  Output extends StructuredData = StructuredData,
>(
  options: DefineToolOptions<Schema, Output>,
): RegisteredLocalTool<
  Schema extends z.ZodObject ? z.output<Schema> : Record<string, never>,
  Output
> {
  const { input } = options;
  const inputSchema = compileToolInput(options.name, input);
  const descriptor = localDescriptor(options, {
    inputSchema,
    policy: options.policy === undefined ? { mode: "read" } : options.policy,
  });

  return {
    descriptor,
    schema: input,
    executionLimit: options.executionLimit?.bind(options),
    run: options.run.bind(options),
    dryRunPreview: options.dryRunPreview?.bind(options),
  };
}
