import { invalidSpec, record, type OpenAPIDocuments } from "./openapi-documents.js";
import { isPlainRecord, MAX_DEPTH } from "./json.js";
import {
  collectSchemas,
  isSchemaNode,
  schemaMaps,
  schemaLists,
  schemaSingles,
  type SchemaNode,
} from "./schema.js";
import type { JsonSchema } from "./types.js";

/** Copy only schemas reachable from one operation. Allocate a local name before
 * following each reference so recursive types keep their identity. */
export function inputSchemas(doc: OpenAPIDocuments) {
  const version30 = String(doc.root.openapi).startsWith("3.0.");
  const definitions: JsonSchema = {};
  const sources = new WeakMap<JsonSchema, JsonSchema>();
  const shared = new Map<SchemaNode, Map<string, string>>();
  const conjuncts = (node: JsonSchema) =>
    collectSchemas(node, "unconditional", (ref, _, depth) => {
      if (depth >= MAX_DEPTH) invalidSpec("OpenAPI reference chain exceeds the maximum depth");
      return doc.target(ref);
    });

  // The same property or item can be constrained at several places in an
  // intersection. Carry those declarations together down the instance path.
  // Do not expand children until visited, since inputs can be recursive.
  const identities = new WeakMap<JsonSchema, number>();
  let nextIdentity = 0;
  function location(nodes: Iterable<JsonSchema>) {
    const readOnly = new Set<string>();
    const fields = new Map<string, Set<JsonSchema>>();
    const items = new Set<JsonSchema>();
    const parts = new Set<JsonSchema>();
    for (const node of nodes) {
      for (const part of conjuncts(node)) {
        if (parts.has(part)) continue;
        if (!isPlainRecord(part.properties) && !isPlainRecord(part.items)) continue;
        parts.add(part);
        if (!identities.has(part)) identities.set(part, nextIdentity++);
        if (isPlainRecord(part.items)) items.add(part.items);
        if (!isPlainRecord(part.properties)) continue;
        for (const [name, field] of Object.entries(part.properties)) {
          if (!isPlainRecord(field)) continue;
          let group = fields.get(name);
          if (!group) fields.set(name, (group = new Set()));
          group.add(field);
          for (const rule of conjuncts(field)) {
            if (rule.readOnly === true) readOnly.add(name);
          }
        }
      }
    }
    // A reference can be reused only under the same enclosing declarations.
    const key = [...parts]
      .map((part) => identities.get(part)!)
      .sort((a, b) => a - b)
      .join(",");
    return { readOnly, fields, items, parts, key };
  }

  // Each multipart field has its own encoding. Even sibling aliases of the
  // same array can require different representations for their items.
  const form = new Map<SchemaNode, Map<string, string>>();
  let count = 0;

  function translate(
    value: unknown,
    depth = 0,
    refs = shared,
    inherited?: ReturnType<typeof location>,
  ): SchemaNode {
    if (depth > MAX_DEPTH) invalidSpec("OpenAPI schema nesting exceeds the maximum depth");
    const child = (value: unknown) => translate(value, depth + 1, refs);
    if (!isSchemaNode(value)) invalidSpec("Expected a JSON schema for an OpenAPI input");
    if (typeof value === "boolean") return value;
    const result: JsonSchema = Object.create(null);
    sources.set(result, value);
    const scope = inherited ?? location([value]);
    const { readOnly } = scope;
    // Alternatives inherit unconditional declarations without contributing
    // branch-specific annotations to sibling alternatives.
    const branch = (rule: unknown) =>
      isPlainRecord(rule)
        ? translate(rule, depth + 1, refs, location([...scope.parts, rule]))
        : child(rule);
    for (const [key, entry] of Object.entries(value)) {
      if (key === "nullable" && !version30) invalidSpec("Use a null type union in OpenAPI 3.1");
      if (key === "$ref") {
        const target = doc.target(value);
        // Do not relax required fields when the same definition is referenced
        // elsewhere, outside this object's read-only context.
        let variants = refs.get(target);
        if (!variants) refs.set(target, (variants = new Map()));
        const context = scope.key;
        let id = variants.get(context);
        if (!id) {
          if (isPlainRecord(target) && target.$ref !== undefined) doc.dereference(target, "schema");
          id = "s" + count++;
          variants.set(context, id);
          definitions[id] = translate(target, depth + 1, refs, scope);
        }
        result.$ref = "#/$defs/" + id;
      } else if (key === "$id" || key === "$dynamicRef") {
        invalidSpec("Schema resource IDs and dynamic references require a custom adapter");
      } else if (schemaMaps.has(key)) {
        const fields: JsonSchema = Object.create(null);
        for (const [name, rule] of Object.entries(record(entry, key))) {
          if (key === "properties" && readOnly.has(name)) {
            // A server-owned property stays disallowed even on an open object.
            fields[name] = false;
          } else if (key === "properties" && isPlainRecord(rule)) {
            const group = scope.fields.get(name)!;
            fields[name] = translate(
              rule,
              depth + 1,
              refs === form ? new Map() : refs,
              location(group),
            );
          } else {
            fields[name] = key === "dependentSchemas" ? branch(rule) : child(rule);
          }
        }
        result[key] = fields;
      } else if (schemaLists.has(key)) {
        if (!Array.isArray(entry)) invalidSpec(`Expected a list for ${key}`);
        result[key] =
          key === "allOf"
            ? entry.map((item) => translate(item, depth + 1, refs, scope))
            : entry.map(key === "prefixItems" ? child : branch);
      } else if (key === "items" && isPlainRecord(entry)) {
        result.items = translate(entry, depth + 1, refs, location(scope.items));
      } else if (key === "then" || key === "else") {
        result[key] = branch(entry);
      } else if (key === "dependentRequired" && readOnly.size) {
        result[key] = Object.fromEntries(
          Object.entries(record(entry, key)).map(([name, deps]) => [
            name,
            Array.isArray(deps) ? deps.filter((dep) => !readOnly.has(dep)) : deps,
          ]),
        );
      } else if (schemaSingles.has(key)) {
        result[key] = child(entry);
      } else if (
        ![
          "xml",
          "$defs",
          "definitions",
          "nullable",
          "example",
          "examples",
          "externalDocs",
        ].includes(key) &&
        !key.startsWith("x-")
      ) {
        result[key] = entry;
      }
    }
    if (readOnly.size && Array.isArray(result.required)) {
      result.required = result.required.filter((name) => !readOnly.has(name));
    }
    if (version30) {
      for (const [limit, exclusive] of [
        ["minimum", "exclusiveMinimum"],
        ["maximum", "exclusiveMaximum"],
      ] as const) {
        if (typeof result[exclusive] !== "boolean") continue;
        if (result[exclusive] && typeof result[limit] === "number") {
          result[exclusive] = result[limit];
          delete result[limit];
        } else delete result[exclusive];
      }
      if (value.nullable === true && typeof result.type === "string")
        result.type = [result.type, "null"];
    }
    return result;
  }

  function finish(root: JsonSchema): JsonSchema {
    return count ? { ...root, $defs: definitions } : root;
  }
  // Form fields are rewritten into transport-specific inputs. Give their
  // references a private graph even if a JSON parameter uses the same type.
  const translateForm = (value: unknown) => translate(value, 0, form);
  return { translate, translateForm, finish, sources, root: { $defs: definitions } };
}
