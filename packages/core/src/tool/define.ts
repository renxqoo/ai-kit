import * as z from "zod";
import { InternalError } from "../errors/index.js";
import type {
  JsonSchema,
  LocalToolHandler,
  RegisteredLocalTool,
  StructuredData,
  ToolDescriptor,
  ToolPolicy,
} from "./types.js";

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
]);

export interface DefineToolOptions<
  Schema extends z.ZodObject | undefined = undefined,
  Output extends StructuredData = StructuredData,
> {
  name: string;
  group?: string;
  description: string;
  input?: Schema;
  positionalArgs?: Schema extends z.ZodObject
    ? readonly Extract<keyof z.input<Schema>, string>[]
    : never;
  policy?: ToolPolicy;
  examples?: readonly Record<string, unknown>[];
  usageHint?: string;
  /** Whether invoking this local tool requires authentication when a required AuthResolver is configured. Defaults to fail-closed (auth required); set `false` explicitly for offline/unauthenticated local tools. */
  requireAuth?: boolean;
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

export function assertValidToolName(name: string): void {
  if (!TOOL_NAME_PATTERN.test(name)) {
    throw new InternalError({
      subtype: "invalid_tool_name",
      message: `Invalid tool name "${name}": use lowercase dot-separated segments like "orders.list"`,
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

export function deriveToolGroup(name: string, explicitGroup?: string): string | undefined {
  if (explicitGroup) return explicitGroup;
  const dot = name.indexOf(".");
  return dot > 0 ? name.slice(0, dot) : undefined;
}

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
  assertValidToolName(options.name);
  if (options.input !== undefined && !isZodObjectSchema(options.input)) {
    throw new InternalError({
      subtype: "invalid_schema",
      message: `defineTool(${options.name}): input must be a Zod v4 object schema`,
    });
  }

  const policy: ToolPolicy = options.policy ?? { mode: "read" };
  if (policy.mode === "write" && policy.idempotencyHeader) {
    assertSafeIdempotencyHeader(policy.idempotencyHeader);
  }

  const inputSchema: JsonSchema = options.input
    ? (z.toJSONSchema(options.input, { io: "input" }) as JsonSchema)
    : EMPTY_OBJECT_SCHEMA;

  if (options.positionalArgs?.length) {
    const props = (inputSchema.properties ?? {}) as Record<string, unknown>;
    for (const field of options.positionalArgs) {
      if (!Object.hasOwn(props, field)) {
        throw new InternalError({
          subtype: "invalid_schema",
          message: `defineTool(${options.name}): positional arg "${field}" does not exist in input schema`,
        });
      }
    }
  }

  const group = deriveToolGroup(options.name, options.group);
  const descriptor: ToolDescriptor = Object.freeze({
    name: options.name,
    ...(group ? { group } : {}),
    description: options.description,
    inputSchema,
    policy,
    source: "local" as const,
    ...(options.examples ? { examples: options.examples } : {}),
    ...(options.usageHint ? { usageHint: options.usageHint } : {}),
    ...(options.positionalArgs ? { positionalArgs: [...options.positionalArgs] } : {}),
    ...(options.requireAuth !== undefined ? { requireAuth: options.requireAuth } : {}),
  });

  return {
    descriptor,
    schema: options.input,
    run: options.run,
    dryRunPreview: options.dryRunPreview,
  };
}

export function isStructuredData(value: unknown): value is StructuredData {
  return value === null || typeof value === "object";
}
