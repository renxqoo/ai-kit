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

/** Structural check resilient across dual/workspace Zod v4 module instances. */
function isZodObjectSchema(value: unknown): value is z.ZodObject {
  if (value instanceof z.ZodObject) return true;
  if (!value || typeof value !== "object") return false;
  const zodMeta = (value as { _zod?: { def?: { type?: unknown } } })._zod;
  return (
    zodMeta?.def?.type === "object" &&
    typeof (value as { safeParseAsync?: unknown }).safeParseAsync === "function"
  );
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
  if (input !== undefined && !isZodObjectSchema(input)) {
    throw new InternalError({
      subtype: "invalid_schema",
      message: `defineTool(${options.name}): input must be a Zod v4 object schema`,
    });
  }

  const inputSchema: JsonSchema = input
    ? (z.toJSONSchema(input, { io: "input" }) as JsonSchema)
    : EMPTY_OBJECT_SCHEMA;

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
