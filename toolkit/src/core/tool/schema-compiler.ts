import { randomUUID } from "node:crypto";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import formats, { type FormatsPlugin } from "ajv-formats";
import { InternalError, ValidationError } from "../errors/index.js";
import { isPlainRecord, MAX_DEPTH } from "./json.js";
import { resolveSchemaRef, type SchemaNode } from "./schema.js";
import { copyUploadMarker, isLocalUpload, isUploadSchema } from "./upload.js";
import type { JsonSchema } from "./types.js";

// NodeNext types the callable CommonJS export as a namespace.
const addFormats = formats as typeof formats & FormatsPlugin;

// Missing types on constraints and overlapping literal/pattern properties are
// legitimate in composed schemas. Keep unknown keywords and formats strict.
const ajv = addFormats(
  new Ajv2020({
    strict: true,
    strictTypes: false,
    strictTuples: false,
    strictRequired: false,
    allowMatchingProperties: true,
    ownProperties: true,
    inlineRefs: 32,
    logger: false,
  }),
);

// Decimal steps refer to JSON numbers. Dividing binary floats can reject 29
// cents, while a fixed tolerance also admits amounts just off the step.
function decimal(value: number) {
  const [digits, exponent] = String(value).split("e");
  const [whole, fraction = ""] = digits!.split(".");
  return { coefficient: BigInt(whole! + fraction), power: Number(exponent ?? 0) - fraction.length };
}

const multipleOf = ajv.getKeyword("multipleOf");
ajv.removeKeyword("multipleOf").addKeyword({
  keyword: "multipleOf",
  error: typeof multipleOf === "object" ? multipleOf.error : undefined,
  type: "number",
  schemaType: "number",
  metaSchema: { type: "number", exclusiveMinimum: 0 },
  errors: false,
  compile(step: number) {
    const divisor = decimal(step);
    return (value: number) => {
      if (!Number.isFinite(value)) return false;
      if (Number.isSafeInteger(value) && Number.isSafeInteger(step)) return value % step === 0;
      const { coefficient, power } = decimal(value);
      const shift = power - divisor.power;
      return shift >= 0
        ? (coefficient * 10n ** BigInt(shift)) % divisor.coefficient === 0n
        : coefficient % (divisor.coefficient * 10n ** BigInt(-shift)) === 0n;
    };
  },
});
// The private rule only exists in the compiled copy. A user-defined field
// called aiKitLocalFile remains an ordinary JSON property.
const localFile = "aiKitLocalFile" + randomUUID().replaceAll("-", "");
const annotations = new Set([
  "$schema",
  "$id",
  "$defs",
  "title",
  "description",
  "default",
  "deprecated",
  "readOnly",
  "writeOnly",
  "examples",
  "contentMediaType",
  "contentEncoding",
  "contentSchema",
]);
const localRule = Object.freeze({ [localFile]: true });
ajv.addKeyword({
  keyword: localFile,
  schemaType: "boolean",
  errors: false,
  validate: (_flag: unknown, input: unknown) => isLocalUpload(input),
});

// A bounded content cache handles mutable SDK schemas and replacement catalogs.
// Ajv's own per-object cache is released after each synchronous compilation.
const registered = new WeakMap<
  JsonSchema,
  { key: string; validate: ValidateFunction; immutable: boolean }
>();
const programs = new Map<string, ValidateFunction>();
const namespace = "urn:ai-kit:input";
const maxPrograms = 256;

function isDeeplyFrozen(root: unknown, seen = new Set<object>()): boolean {
  if (root === null || typeof root !== "object") return true;
  if (seen.has(root)) return true;
  if (!Object.isFrozen(root)) return false;
  seen.add(root);
  if (Array.isArray(root)) {
    for (let i = 0; i < root.length; i++) {
      if (!isDeeplyFrozen(root[i], seen)) return false;
    }
    return true;
  }
  if (!isPlainRecord(root)) return false;
  for (const key of Object.getOwnPropertyNames(root)) {
    const desc = Object.getOwnPropertyDescriptor(root, key);
    if (!desc || !("value" in desc)) return false;
    if (!isDeeplyFrozen(desc.value, seen)) return false;
  }
  return true;
}

/** Snapshot and deep-freeze a validated registration schema so subsequent invocations skip re-serialization. */
export function freezeSchema(root: JsonSchema): JsonSchema {
  if (isDeeplyFrozen(root)) return root;
  const clones = new Map<object, unknown>();
  function clone(value: unknown): unknown {
    if (value === null || typeof value !== "object") return value;
    if (clones.has(value)) return clones.get(value);
    if (Array.isArray(value)) {
      const copy: unknown[] = new Array(value.length);
      clones.set(value, copy);
      for (let i = 0; i < value.length; i++) copy[i] = clone(value[i]);
      return Object.freeze(copy);
    }
    if (!isPlainRecord(value)) return value;
    const copy: JsonSchema = Object.create(
      Object.getPrototypeOf(value) === null ? null : Object.prototype,
    );
    copyUploadMarker(value, copy);
    clones.set(value, copy);
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      copy[key] = clone(value[key]);
    }
    return Object.freeze(copy);
  }
  return clone(root) as JsonSchema;
}

function unsupported(reason: string): never {
  throw new Error(reason);
}

// Check reference topology before code generation. Descending into a property
// or item changes the instance location and permits a recursive type.
function prepare(root: JsonSchema) {
  const checked = new Set<JsonSchema>();
  const active = new Set<JsonSchema>();
  const pending: unknown[] = [root];
  function visit(raw: unknown, depth: number) {
    if (!isPlainRecord(raw) || checked.has(raw)) return;
    if (active.has(raw)) unsupported("Reference cycle at the same input location");
    if (depth > MAX_DEPTH) unsupported("Schema reference chain exceeds the depth limit");
    active.add(raw);
    if (raw !== root && Object.hasOwn(raw, "$id"))
      unsupported("Nested schema resource IDs are unsupported");
    // Strict mode checks generated code paths. Also check unreferenced definitions.
    for (const key of Object.keys(raw)) {
      if (!annotations.has(key) && !ajv.getKeyword(key)) unsupported("Unknown keyword " + key);
    }
    for (const key of [
      "$async",
      "$dynamicRef",
      "$dynamicAnchor",
      "$recursiveRef",
      "$recursiveAnchor",
      "nullable",
      "dependencies",
    ]) {
      if (Object.hasOwn(raw, key)) unsupported("Unsupported keyword " + key);
    }
    if (typeof raw.format === "string" && !Object.hasOwn(ajv.formats, raw.format))
      unsupported("Unknown format " + raw.format);
    if (typeof raw.$ref === "string") {
      const target = resolveSchemaRef(root, raw.$ref);
      if (target === null) unsupported("Expected a resolvable local JSON Pointer");
      visit(target, depth + 1);
    }
    for (const key of ["if", "then", "else", "not"]) visit(raw[key], depth + 1);
    // Inspect standalone branches before removing draft 2020-12 no-ops.
    if (raw.if === undefined) {
      delete raw.then;
      delete raw.else;
    } else if (raw.then === undefined && raw.else === undefined) delete raw.if;
    for (const key of ["allOf", "anyOf", "oneOf"]) {
      const branches = raw[key];
      if (Array.isArray(branches)) for (const branch of branches) visit(branch, depth + 1);
    }
    if (isPlainRecord(raw.dependentSchemas))
      for (const dep of Object.values(raw.dependentSchemas)) visit(dep, depth + 1);
    for (const key of ["properties", "patternProperties", "$defs"]) {
      const map = raw[key];
      if (isPlainRecord(map)) for (const child of Object.values(map)) pending.push(child);
    }
    for (const key of [
      "additionalProperties",
      "unevaluatedProperties",
      "items",
      "unevaluatedItems",
      "propertyNames",
      "contains",
      "contentSchema",
    ])
      pending.push(raw[key]);
    if (Array.isArray(raw.prefixItems)) for (const item of raw.prefixItems) pending.push(item);
    active.delete(raw);
    checked.add(raw);
  }
  while (pending.length) visit(pending.pop(), 0);
}

function serialize(_key: string, value: unknown) {
  if (typeof value === "symbol" || typeof value === "function")
    unsupported("Expected a JSON value");
  if (typeof value === "number" && !Number.isFinite(value)) unsupported("Non-finite schema number");
  if (value === localRule || !isPlainRecord(value)) return value;
  if (Object.hasOwn(value, localFile)) unsupported("Reserved keyword " + localFile);
  // Test the private handle as a condition. An ordinary JSON caller then
  // receives only public validation failures, never a failed internal rule.
  if (isUploadSchema(value))
    return { ...value, required: ["filename"], if: localRule, else: { required: ["base64"] } };
  return value;
}

export function compileSchema(root: JsonSchema, field?: SchemaNode): ValidateFunction {
  if (field === undefined) {
    const saved = registered.get(root);
    if (saved?.immutable) return saved.validate;
  }
  try {
    const key = JSON.stringify(field === undefined ? [root] : [root, field], serialize);
    const saved = field === undefined ? registered.get(root) : undefined;
    if (saved?.key === key) {
      if (isDeeplyFrozen(root)) saved.immutable = true;
      return saved.validate;
    }
    const hit = programs.get(key);
    if (hit) {
      programs.delete(key);
      programs.set(key, hit);
      if (field === undefined)
        registered.set(root, { key, validate: hit, immutable: isDeeplyFrozen(root) });
      return hit;
    }
    const [schema, candidate] = JSON.parse(key) as [JsonSchema, SchemaNode?];
    if (!isPlainRecord(schema)) unsupported("Expected an object input schema");
    let validate: ValidateFunction;
    try {
      if (candidate === undefined) {
        prepare(schema);
        validate = ajv.compile(schema);
      } else {
        // Attach a synthesized CLI rule to its original resource. All fragment
        // references inside the rule still resolve against the tool's root.
        const defs = isPlainRecord(schema.$defs) ? schema.$defs : {};
        let name = "candidate";
        while (Object.hasOwn(defs, name)) name += "_";
        schema.$defs = { ...defs, [name]: candidate };
        prepare(schema);
        ajv.addSchema(schema, namespace);
        validate =
          ajv.getSchema(namespace + "#/$defs/" + name) ?? unsupported("Cannot resolve subschema");
      }
    } finally {
      ajv.removeSchema();
    }
    if (field === undefined)
      registered.set(root, { key, validate, immutable: isDeeplyFrozen(root) });
    if (key.length <= 65536) {
      if (programs.size >= maxPrograms) programs.delete(programs.keys().next().value!);
      programs.set(key, validate);
    }
    return validate;
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : "Invalid JSON Schema";
    throw new ValidationError({
      subtype: "invalid_schema",
      message: "Cannot compile input schema. " + reason.slice(0, 300),
      cause,
    });
  }
}

export function assertInputSchema(
  schema: unknown,
  name: string,
  remote = false,
): asserts schema is JsonSchema {
  try {
    if (!isPlainRecord(schema) || (schema.type !== undefined && schema.type !== "object"))
      unsupported("Expected an object input schema");
    compileSchema(schema);
  } catch (cause) {
    throw new InternalError({
      subtype: remote ? "invalid_catalog_response" : "invalid_schema",
      message:
        "Invalid input schema for " + name + ". " + (cause instanceof Error ? cause.message : ""),
      cause,
    });
  }
}
