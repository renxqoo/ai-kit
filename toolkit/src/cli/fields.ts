import { toKebabCase } from "../core/tool/contract.js";
import {
  isPlainRecord,
  schemasAtValue,
  type JsonSchema,
  type ToolDescriptor,
} from "../core/tool/contract-entry.js";
import { isUploadSchema } from "../core/tool/upload.js";
import { propertyRules } from "../core/tool/schema.js";

export const FRAMEWORK_FLAGS: ReadonlySet<string> = new Set([
  "help",
  "json",
  "no-json",
  "input",
  "input-file",
  "dry-run",
  "yes",
  "idempotency-key",
]);

/** Only unconditional declarations can make a flag required across all variants. */
export function objectFields(root: JsonSchema, object: JsonSchema = root) {
  const properties: Record<string, unknown> = Object.create(null);
  const required = new Set<string>();
  const scopes: ReturnType<typeof propertyRules>[] = [];
  for (const node of schemasAtValue(root, object, false)) {
    if (Array.isArray(node.required)) {
      for (const name of node.required) if (typeof name === "string") required.add(name);
    }
    const scope = propertyRules(node);
    scopes.push(scope);
    for (const [name, schema] of Object.entries(scope.properties)) {
      if (
        properties[name] !== false &&
        (schema === false || isPlainRecord(schema) || !Object.hasOwn(properties, name))
      )
        properties[name] = schema;
    }
  }
  // Reserve exact spellings before hiding forbidden fields. Otherwise a
  // read-only name can become another field's alias or boolean negation.
  const flags = toolFlagBindings(properties);
  for (const name of Object.keys(properties)) {
    if (properties[name] !== false) continue;
    flags.set(name, null);
    delete properties[name];
  }

  // A command name can resolve to different schemas across catalog listings.
  // Reuse analysis only within this parse or help render, keyed by the canonical name.
  const inspected = new Map<string, FlagSchema>();
  function schemaFor(name: string): FlagSchema {
    let field = inspected.get(name);
    if (!field) {
      // Only declared names produce flags. Their values must also satisfy every
      // matching pattern and each applicable fallback across allOf and $ref.
      const rules = scopes.flatMap((scope) => scope.forKey(name) ?? [false]);
      const schema = rules.length > 1 ? { allOf: rules } : rules[0];
      field = inspectFlagSchema(isPlainRecord(schema) ? schema : {}, root);
      inspected.set(name, field);
    }
    return field;
  }

  return { properties, required, flags, schemaFor };
}

export function toolFields(tool: ToolDescriptor, reserved?: readonly string[]) {
  const { properties, required, flags, schemaFor } = objectFields(tool.inputSchema);
  for (const key of reserved ?? []) flags.delete(key);
  const cursor = properties.nextToken;
  const canPage =
    tool.policy.mode === "read" &&
    !Object.hasOwn(properties, "all") &&
    !flags.has("all") &&
    isPlainRecord(cursor) &&
    schemaFor("nextToken").types.includes("string");
  if (canPage) schemaFor("nextToken").opaqueCursor = true;
  return { properties, required, flags, canPage, schemaFor };
}

/** Exact property names win. A generated alias must identify just one field, in any schema order. */
function toolFlagBindings(properties: Record<string, unknown>) {
  const flags = new Map<string, { name: string } | null>();
  for (const [name, schema] of Object.entries(properties)) {
    if (!isPlainRecord(schema) || !name || name.includes("=") || FRAMEWORK_FLAGS.has(name))
      continue;
    const field = { name };
    flags.set(name, field);
    const alias = toKebabCase(name);
    if (!FRAMEWORK_FLAGS.has(alias) && !Object.hasOwn(properties, alias)) {
      // Keep an ambiguous alias reserved so it cannot be mistaken for a negated boolean.
      flags.set(alias, flags.has(alias) ? null : field);
    }
  }
  return flags;
}

export function fieldLabel(key: string, flags: ReturnType<typeof toolFlagBindings>): string {
  const alias = toKebabCase(key);
  if (flags.get(alias)?.name === key) return "--" + alias;
  return flags.get(key)?.name === key ? "--" + key : key + " (via --input)";
}

export type ToolFields = ReturnType<typeof toolFields>;

export interface FlagSchema {
  root: JsonSchema;
  schema: JsonSchema;
  types: readonly string[];
  opaqueCursor?: boolean;
  upload?: boolean;
  nullable: boolean;
  itemAt?: (index: number) => FlagSchema;
}

/** Keep flag parsing and help on the same union branches, including nested array item schemas. */
function inspectFlagSchema(schema: JsonSchema, root: JsonSchema): FlagSchema {
  const types = new Set<string>();
  let prefixLength = 0;
  let upload = false;
  for (const node of schemasAtValue(root, schema)) {
    if (isUploadSchema(node)) upload = true;
    for (const type of Array.isArray(node.type) ? node.type : [node.type]) {
      if (typeof type === "string") types.add(type);
    }
    if (node.type === undefined) {
      const literals = Object.hasOwn(node, "const") ? [node.const] : node.enum;
      if (Array.isArray(literals)) {
        for (const value of literals) {
          if (value === null) types.add("null");
          else if (typeof value !== "object") types.add(typeof value);
        }
      }
    }
    if (Array.isArray(node.prefixItems))
      prefixLength = Math.max(prefixLength, node.prefixItems.length);
  }
  const nullable = types.delete("null");
  const field: FlagSchema = { root, schema, types: [...types], nullable, upload };
  if (types.size === 1 && types.has("array")) field.itemAt = arrayItems(schema, root, prefixLength);
  return field;
}

/** Tuple positions can differ. Once all prefixes end, repeated flags share the same item schema. */
function arrayItems(schema: JsonSchema, root: JsonSchema, prefixLength: number) {
  let rest: FlagSchema | undefined;
  return (index: number): FlagSchema => {
    if (index >= prefixLength && rest) return rest;
    const item = inspectFlagSchema(projectItem(root, schema, index, new Set()), root);
    if (index >= prefixLength) rest = item;
    return item;
  };
}

// A tuple position must satisfy every unconditional array constraint. Alternative
// arrays may share the same element type, even when only one whole array matches.
function projectItem(
  root: JsonSchema,
  schema: JsonSchema,
  index: number,
  path: Set<JsonSchema>,
): JsonSchema {
  if (path.has(schema)) return {};
  path.add(schema);
  const allOf: unknown[] = [];
  for (const node of schemasAtValue(root, schema, false)) {
    const { prefixItems, items } = node;
    const item =
      Array.isArray(prefixItems) && index < prefixItems.length ? prefixItems[index] : items;
    if (item !== undefined) allOf.push(item);
    for (const alternatives of [node.anyOf, node.oneOf]) {
      if (Array.isArray(alternatives)) {
        allOf.push({
          anyOf: alternatives.map((branch) =>
            isPlainRecord(branch) ? projectItem(root, branch, index, path) : branch,
          ),
        });
      }
    }
  }
  path.delete(schema);
  return { allOf };
}
