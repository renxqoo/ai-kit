import { InternalError } from "../errors/index.js";
import { assertToolPolicy, assertValidToolName, deriveToolGroup } from "./contract.js";
import { isPlainRecord } from "./json.js";
import { assertInputSchema, freezeSchema } from "./schema-compiler.js";
import { schemasAtValue } from "./schema.js";
import type { ToolDescriptor } from "./types.js";

export interface LocalToolFields {
  name: string;
  group?: string;
  /** Defaults to the canonical name. */
  description?: string;
  examples?: readonly Record<string, unknown>[];
  usageHint?: string;
  /** Set false for offline tools when a required auth resolver is configured. */
  requireAuth?: boolean;
  /** Set true when the handler calls an external system. */
  openWorld?: boolean;
}

/** Publish only the shared contract. A service binding may also carry private routing metadata. */
export function localDescriptor(
  options: LocalToolFields & { positionalArgs?: readonly string[] },
  {
    name = options.name,
    openWorld = options.openWorld,
    inputSchema,
    policy,
  }: Pick<ToolDescriptor, "inputSchema" | "policy" | "openWorld"> & { name?: string },
): ToolDescriptor {
  assertValidToolName(name);
  assertToolPolicy(policy, name);
  assertInputSchema(inputSchema, name);
  const frozenSchema = freezeSchema(inputSchema);
  assertInputSchema(frozenSchema, name);
  if (options.positionalArgs?.length) {
    const schemas = [...schemasAtValue(frozenSchema, frozenSchema, false)];
    for (const field of options.positionalArgs) {
      if (
        !schemas.some(
          ({ properties }) => isPlainRecord(properties) && Object.hasOwn(properties, field),
        )
      ) {
        throw new InternalError({
          subtype: "invalid_schema",
          message: `Tool "${name}": positional arg "${field}" does not exist in input schema`,
        });
      }
    }
  }
  const group = deriveToolGroup(name, options.group);
  const frozenPolicy =
    policy.mode === "write" && policy.sensitiveFields !== undefined
      ? Object.freeze({ ...policy, sensitiveFields: Object.freeze([...policy.sensitiveFields]) })
      : Object.freeze({ ...policy });
  return Object.freeze({
    name,
    ...(group ? { group } : {}),
    description: options.description ?? name,
    inputSchema: frozenSchema,
    policy: frozenPolicy,
    source: "local" as const,
    ...(openWorld !== undefined ? { openWorld } : {}),
    ...(options.examples ? { examples: options.examples } : {}),
    ...(options.usageHint ? { usageHint: options.usageHint } : {}),
    ...(options.positionalArgs ? { positionalArgs: [...options.positionalArgs] } : {}),
    ...(options.requireAuth !== undefined ? { requireAuth: options.requireAuth } : {}),
  });
}
