import { isPlainRecord } from "./json.js";
import type { JsonSchema } from "./types.js";

export type SchemaNode = JsonSchema | boolean;

export function isSchemaNode(value: unknown): value is SchemaNode {
  return typeof value === "boolean" || isPlainRecord(value);
}

// Walk schema locations only. Property names, enum literals and defaults are data.
export const schemaMaps = new Set(["properties", "patternProperties", "dependentSchemas"]);
export const schemaLists = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
export const schemaSingles = new Set([
  "additionalProperties",
  "items",
  "not",
  "if",
  "then",
  "else",
  "propertyNames",
  "contains",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contentSchema",
]);

/** Traverse schema positions only, including definitions reached by fragment references. */
export function* schemaNodes(root: JsonSchema) {
  const pending = new Set([root]);
  for (const node of pending) {
    yield node;
    for (const [key, value] of Object.entries(node)) {
      if (schemaSingles.has(key) && isPlainRecord(value)) pending.add(value);
      else if (
        ((key === "$defs" || key === "definitions" || schemaMaps.has(key)) &&
          isPlainRecord(value)) ||
        (schemaLists.has(key) && Array.isArray(value))
      ) {
        for (const child of Object.values(value)) if (isPlainRecord(child)) pending.add(child);
      }
    }
  }
}

/** Move a local schema below a new root, preserving pointer targets. A JSON
 * copy separates shared schema and literal occurrences before rewriting. */
export function relocateSchema(root: JsonSchema, prefix: string): JsonSchema {
  const nested: JsonSchema = JSON.parse(JSON.stringify(root));
  delete nested.$id;
  for (const node of schemaNodes(nested)) {
    if (typeof node.$ref === "string" && node.$ref.startsWith("#"))
      node.$ref = prefix + node.$ref.slice(1);
  }
  return nested;
}

/** A literal name and every matching pattern constrain the same value. The
 * fallback applies only when this particular object schema covers neither. */
export function propertyRules(schema: JsonSchema) {
  const properties = isPlainRecord(schema.properties) ? schema.properties : {};
  const patterns: [RegExp, SchemaNode][] = [];
  if (isPlainRecord(schema.patternProperties)) {
    for (const [pattern, rule] of Object.entries(schema.patternProperties)) {
      if (isSchemaNode(rule)) patterns.push([new RegExp(pattern, "u"), rule]);
    }
  }
  const additional = schema.additionalProperties;
  function forKey(key: string): SchemaNode[] | null {
    const rules: SchemaNode[] = [];
    const field = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (isSchemaNode(field)) rules.push(field);
    for (const [pattern, rule] of patterns) if (pattern.test(key)) rules.push(rule);
    if (rules.length === 0) {
      if (additional === false) return null;
      if (isPlainRecord(additional)) rules.push(additional);
    }
    return rules;
  }
  return { properties, patterns, forKey };
}

/** Object schemas expose properties and type information to CLI consumers. */
export function resolveJsonPointerRef(root: JsonSchema, ref: string): JsonSchema | null {
  const target = resolveSchemaRef(root, ref);
  return isPlainRecord(target) ? target : null;
}

/** Schemas evaluated at one input location. Never descend into properties or array items. */
export function schemasAtValue(
  root: JsonSchema,
  schema: JsonSchema = root,
  includeAlternatives = true,
): ReadonlySet<JsonSchema> {
  return collectSchemas(schema, includeAlternatives ? "alternatives" : "unconditional", (_, ref) =>
    resolveSchemaRef(root, ref),
  );
}

/** Tests may observe injected fields even though they do not declare CLI flag types. */
export function constraintsAtValue(root: JsonSchema, schema = root): ReadonlySet<JsonSchema> {
  return collectSchemas(schema, "conditions", (_, ref) => resolveSchemaRef(root, ref));
}

export function collectSchemas(
  schema: JsonSchema,
  mode: "unconditional" | "alternatives" | "conditions",
  resolve: (node: JsonSchema, ref: string, depth: number) => SchemaNode | null,
) {
  const seen = new Set([schema]);
  const keywords = mode === "unconditional" ? ["allOf"] : ["allOf", "anyOf", "oneOf"];
  // Set iteration visits each breadth-first layer in insertion order. A
  // resolver loading external documents must be able to bound this walk too.
  let depth = 0,
    index = 0,
    layerEnd = seen.size;
  for (const node of seen) {
    if (index++ === layerEnd) {
      depth++;
      layerEnd = seen.size;
    }
    if (typeof node.$ref === "string") {
      const target = resolve(node, node.$ref, depth);
      if (isPlainRecord(target)) seen.add(target);
    }
    for (const keyword of keywords) {
      const branches = node[keyword];
      if (Array.isArray(branches)) {
        for (const branch of branches) if (isPlainRecord(branch)) seen.add(branch);
      }
    }
    if (mode === "conditions") {
      if (isPlainRecord(node.not)) seen.add(node.not);
      if (isSchemaNode(node.if) && (isSchemaNode(node.then) || isSchemaNode(node.else))) {
        for (const branch of [node.if, node.then, node.else])
          if (isPlainRecord(branch)) seen.add(branch);
      }
      if (isPlainRecord(node.dependentSchemas)) {
        for (const branch of Object.values(node.dependentSchemas))
          if (isPlainRecord(branch)) seen.add(branch);
      }
    }
  }
  return seen;
}

export function resolveSchemaRef(root: JsonSchema, ref: string): SchemaNode | null {
  if (ref === "#") return root;
  if (!ref.startsWith("#")) return null;
  let pointer: string;
  try {
    pointer = decodeURIComponent(ref.slice(1));
  } catch {
    return null;
  }
  if (!pointer.startsWith("/")) return null;
  let cursor: unknown = root;
  for (const token of pointer.slice(1).split("/")) {
    if (/~(?![01])/.test(token)) return null;
    const part = token.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(cursor)) {
      if (!/^(?:0|[1-9]\d*)$/.test(part) || !Object.hasOwn(cursor, part)) return null;
      cursor = cursor[Number(part)];
    } else {
      if (!isPlainRecord(cursor) || !Object.hasOwn(cursor, part)) return null;
      cursor = cursor[part];
    }
  }
  return isSchemaNode(cursor) ? cursor : null;
}
