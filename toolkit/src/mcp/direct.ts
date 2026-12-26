import type { Tool as McpTool } from "@modelcontextprotocol/sdk/types.js";
import { ValidationError } from "../core/errors/index.js";
import {
  isPlainRecord,
  matchesJsonSchema,
  type JsonSchema,
  type ToolDescriptor,
  type WritePolicy,
} from "../core/tool/contract-entry.js";
import {
  constraintsAtValue,
  isSchemaNode,
  propertyRules,
  schemasAtValue,
  schemaNodes,
  relocateSchema,
} from "../core/tool/schema.js";
import {
  assertOptionalBoolean,
  assertOptionalString,
  META_CONTROLS,
  type ToolArguments,
} from "./call.js";

/** Standard names use dots as separators. Custom names with literal underscores
 * use a disjoint, escaped namespace independent of other enabled tools. */
export function toMcpToolName(canonicalName: string): string {
  if (canonicalName.includes("_") || canonicalName.startsWith(".")) {
    return "__" + canonicalName.replaceAll("_", "_u").replaceAll(".", "_d");
  }
  return canonicalName.replaceAll(".", "_");
}

const DIRECT_CONTROLS = {
  _dryRun: { type: "boolean", description: "Preview without mutating state" },
  _confirm: {
    type: "boolean",
    description: "Set true only after explicit user confirmation for this write operation",
  },
  _idempotencyKey: META_CONTROLS.idempotencyKey,
};
const CONTROL_ARGS = Object.keys(DIRECT_CONTROLS);
const META_ARGS = Object.keys(META_CONTROLS);

function publishedControls(policy: WritePolicy) {
  return {
    ...(policy.dryRun ? { _dryRun: DIRECT_CONTROLS._dryRun } : {}),
    ...(policy.confirmation === "required" ? { _confirm: DIRECT_CONTROLS._confirm } : {}),
    ...(policy.idempotency ? { _idempotencyKey: DIRECT_CONTROLS._idempotencyKey } : {}),
  };
}

function addRequired(names: Set<string>, required: unknown) {
  if (!Array.isArray(required)) return;
  for (const key of required) if (typeof key === "string") names.add(key);
}

function addDeclaredFields(names: Set<string>, schema: JsonSchema) {
  if (isPlainRecord(schema.properties)) {
    for (const key of Object.keys(schema.properties)) names.add(key);
  }
  addRequired(names, schema.required);
  const literals = [schema.const, ...(Array.isArray(schema.enum) ? schema.enum : [])].filter(
    isPlainRecord,
  );
  for (const literal of literals) for (const key of Object.keys(literal)) names.add(key);
  return literals.length > 0;
}

function declaredNames(root: JsonSchema) {
  const declared = new Set<string>();
  for (const schema of schemasAtValue(root)) addDeclaredFields(declared, schema);
  return declared;
}

// A condition can inspect an undeclared dryRun. Treating that as a declaration
// would let a misplaced preview pass through to a commit handler.
function mentionsUndeclaredControl(root: JsonSchema, names: Set<string>) {
  if (!META_ARGS.some((key) => names.has(key))) return false;
  const declared = declaredNames(root);
  return META_ARGS.some((key) => names.has(key) && !declared.has(key));
}

// Preserve business pointers under the envelope while keeping a single
// schema resource. The same tool can then be imported and wrapped again.
function wrappedInput(root: JsonSchema, key: string) {
  const nested = relocateSchema(root, "#/properties/" + key);
  nested.type = "object";
  return nested;
}

function referencesRoot(root: JsonSchema): boolean {
  for (const node of schemaNodes(root)) if (node.$ref === "#") return true;
  return false;
}

// Only follow schemas evaluated against the same object. A property's nested
// children have a separate namespace and cannot collide with top-level controls.
function directArguments(tool: ToolDescriptor) {
  if (tool.policy.mode === "read") {
    return {
      names: declaredNames(tool.inputSchema),
      envelope: undefined,
      misplaced: [] as string[],
      fields: {},
    };
  }
  const fields = publishedControls(tool.policy);
  const published = Object.keys(fields);
  const names = new Set<string>();
  let needsIsolation = false;
  for (const schema of constraintsAtValue(tool.inputSchema)) {
    // Even a declared extra property breaks equality with a whole-object literal.
    const hasLiteral = addDeclaredFields(names, schema);
    if (hasLiteral) needsIsolation = true;
    if (isPlainRecord(schema.dependentRequired)) {
      for (const [key, required] of Object.entries(schema.dependentRequired)) {
        names.add(key);
        addRequired(names, required);
      }
    }
    if (isPlainRecord(schema.dependentSchemas)) {
      for (const key of Object.keys(schema.dependentSchemas)) names.add(key);
    }
    for (const [pattern] of propertyRules(schema).patterns) {
      for (const key of CONTROL_ARGS) if (pattern.test(key)) names.add(key);
    }
    // Counts and property name restrictions see every key, including declared controls.
    const nameRule = schema.propertyNames;
    if (
      (typeof schema.minProperties === "number" && schema.minProperties > 0) ||
      typeof schema.maxProperties === "number" ||
      (isSchemaNode(nameRule) &&
        published.some((name) => !matchesJsonSchema(tool.inputSchema, nameRule, name)))
    ) {
      needsIsolation = true;
    }
    // Adding top-level controls does not open a closed schema in a separate
    // $ref or composition branch, even if the controls have distinct names.
    if (
      schema !== tool.inputSchema &&
      (schema.additionalProperties === false ||
        isPlainRecord(schema.additionalProperties) ||
        isPlainRecord(schema.unevaluatedProperties) ||
        schema.unevaluatedProperties === false)
    ) {
      needsIsolation = true;
    }
  }

  // Keep write controls at the top level. Choose a wrapper name that cannot
  // match any existing business field sent by a formerly flat caller.
  let envelope: string | undefined;
  if (
    CONTROL_ARGS.some((key) => names.has(key)) ||
    mentionsUndeclaredControl(tool.inputSchema, names) ||
    (published.length > 0 && (needsIsolation || referencesRoot(tool.inputSchema)))
  ) {
    envelope = "input";
    while (names.has(envelope)) envelope = "_" + envelope;
  }
  // A Zod object may silently strip an unknown dryRun before the commit handler.
  // Declared business fields keep their meaning. Wrapped calls are already closed.
  const misplaced = envelope ? [] : META_ARGS.filter((name) => !names.has(name));
  return { envelope, names, misplaced, fields };
}

export function descriptorToMcpTool(tool: ToolDescriptor): McpTool {
  const mcpName = toMcpToolName(tool.name);
  // Read-only listings publish the business schema unchanged, without traversing its branches.
  const controls = tool.policy.mode === "write" ? directArguments(tool) : undefined;
  const key = controls?.envelope;
  const baseSchema: JsonSchema = key
    ? {
        properties: { [key]: wrappedInput(tool.inputSchema, key) },
        required: [key],
        additionalProperties: false,
      }
    : tool.inputSchema;
  const props: Record<string, unknown> = isPlainRecord(baseSchema.properties)
    ? { ...baseSchema.properties }
    : {};

  if (controls) {
    if (baseSchema.additionalProperties !== false) {
      for (const field of controls.misplaced) props[field] = false;
    }
    Object.assign(props, controls.fields);
  }

  // MCP requires each top-level property schema to be an object, even
  // though JSON Schema also permits true and false in that position.
  for (const [field, rule] of Object.entries(props)) {
    if (typeof rule === "boolean") props[field] = rule ? {} : { not: {} };
  }

  return {
    name: mcpName,
    description: tool.usageHint ? `${tool.description}\n${tool.usageHint}` : tool.description,
    inputSchema: {
      ...baseSchema,
      type: "object",
      properties: props,
    } as McpTool["inputSchema"],
    annotations: {
      readOnlyHint: tool.policy.mode === "read",
      destructiveHint: tool.policy.mode === "write" && tool.policy.confirmation === "required",
      idempotentHint:
        tool.policy.mode === "read" ||
        (tool.policy.mode === "write" && tool.policy.idempotency === "required"),
      openWorldHint: tool.openWorld ?? tool.source === "remote",
    },
  };
}

export function extractControlArgs(
  raw: Record<string, unknown>,
  descriptor: ToolDescriptor,
): ToolArguments {
  const { envelope, names, misplaced } = directArguments(descriptor);
  let cleanInput: Record<string, unknown> = Object.create(null);
  let dryRun = false;
  let confirmed = false;
  let idempotencyKey: string | undefined;

  for (const [key, value] of Object.entries(raw)) {
    if (misplaced.includes(key)) {
      throw new ValidationError({
        subtype: "invalid_argument",
        message:
          "Use the direct write controls advertised by tools/list, such as _dryRun for previews.",
        details: { param: key },
      });
    }
    if (!envelope && (names.has(key) || (descriptor.policy.mode === "read" && key !== "_dryRun"))) {
      cleanInput[key] = value;
    } else if (key === "_dryRun") {
      dryRun = assertOptionalBoolean(value, "_dryRun");
    } else if (key === "_confirm") {
      confirmed = assertOptionalBoolean(value, "_confirm");
    } else if (key === "_idempotencyKey") {
      idempotencyKey = assertOptionalString(value, "_idempotencyKey");
    } else {
      cleanInput[key] = value;
    }
  }
  if (envelope) {
    const input = cleanInput[envelope];
    if (!isPlainRecord(input) || Object.keys(cleanInput).length !== 1) {
      throw new ValidationError({
        subtype: "invalid_argument",
        message: `Place business fields inside "${envelope}" and write controls at the top level`,
        details: { param: envelope },
      });
    }
    cleanInput = input;
  }
  return { input: cleanInput, dryRun, confirmed, idempotencyKey };
}
