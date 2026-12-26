import { isJsonType, type FieldEncoding, type PathEncoding } from "../http/encoding.js";
import { isInputHeader } from "./contract.js";
import { isPlainRecord } from "./json.js";
import { invalidSpec, record, type OpenAPIDocuments } from "./openapi-documents.js";
import type { inputSchemas } from "./openapi-schema.js";
import { pathParameters } from "./rest.js";
import { schemasAtValue } from "./schema.js";
import type { JsonSchema } from "./types.js";

type Translator = ReturnType<typeof inputSchemas>;

export function formEncoding(raw: JsonSchema, label: string): FieldEncoding {
  const style = raw.style ?? "form";
  const explode = raw.explode ?? (style === "form" || style === "deepObject");
  if (
    typeof explode !== "boolean" ||
    (raw.allowReserved !== undefined && typeof raw.allowReserved !== "boolean") ||
    (style !== "form" &&
      style !== "deepObject" &&
      style !== "pipeDelimited" &&
      style !== "spaceDelimited") ||
    (style !== "form" && (style === "deepObject") !== explode)
  )
    invalidSpec(`Unsupported encoding for "${label}"`);
  return { style, explode, allowReserved: raw.allowReserved === true };
}

function hasType(rule: JsonSchema, type: string) {
  return Array.isArray(rule.type) ? rule.type.includes(type) : rule.type === type;
}

function structured(rule: JsonSchema) {
  return (
    hasType(rule, "array") ||
    hasType(rule, "object") ||
    rule.items !== undefined ||
    rule.properties !== undefined
  );
}

/** A parameter must survive serialization. Reflect the scalar/flat collection
 * constraints in both the published schema and runtime validation. */
export function restrictField(root: JsonSchema, field: JsonSchema, style: string, name: string) {
  const unsupported = () => invalidSpec(`Unsupported parameter encoding for "${name}"`);
  const shapes = new Set<string>();
  let properties = false;
  for (const rule of schemasAtValue(root, field)) {
    if (hasType(rule, "array") || rule.items !== undefined) shapes.add("array");
    if (hasType(rule, "object") || rule.properties !== undefined) shapes.add("object");
    if (["string", "integer", "number", "boolean"].some((type) => hasType(rule, type)))
      shapes.add("scalar");
    const children = [rule.items, rule.additionalProperties];
    if (isPlainRecord(rule.properties)) {
      properties = true;
      children.push(...Object.values(rule.properties));
    }
    for (const child of children) {
      if (isPlainRecord(child) && [...schemasAtValue(root, child)].some(structured)) unsupported();
    }
  }
  const object = shapes.has("object"),
    array = shapes.has("array");
  if (
    shapes.size > 1 ||
    (style === "deepObject" && !object) ||
    (object && !properties && style === "form") ||
    (["spaceDelimited", "pipeDelimited"].includes(style) && !array && !object)
  )
    unsupported();
  const scalar = { not: { type: ["null", "object", "array"] } };
  if (array || object || typeof field.type !== "string") {
    const wire = array
      ? { type: "array", minItems: 1, items: scalar }
      : object
        ? { type: "object", minProperties: 1, additionalProperties: scalar }
        : scalar;
    field.allOf = [...(Array.isArray(field.allOf) ? field.allOf : []), wire];
  }
}

function parameters(doc: OpenAPIDocuments, scopes: JsonSchema[], allowHeaderParams: boolean) {
  const params = new Map<string, JsonSchema>();
  for (const scope of scopes) {
    if (scope.parameters === undefined) continue;
    if (!Array.isArray(scope.parameters)) invalidSpec("Expected a list of parameters");
    const seen = new Set<string>();
    for (const value of scope.parameters) {
      const param = doc.dereference(value, "parameter");
      if (
        typeof param.name !== "string" ||
        !param.name ||
        (param.in !== "path" &&
          param.in !== "query" &&
          !(allowHeaderParams && param.in === "header"))
      )
        invalidSpec("Expected named path or query parameters");
      if (param.in === "header" && !isInputHeader(param.name))
        invalidSpec("Unsupported header parameter " + param.name);
      const key = param.in + ":" + (param.in === "header" ? param.name.toLowerCase() : param.name);
      if (seen.has(key)) invalidSpec(`Duplicate parameter "${param.name}"`);
      seen.add(key);
      params.set(key, param);
    }
  }
  return params.values();
}

export function compileParameters(
  doc: OpenAPIDocuments,
  translator: Translator,
  template: string,
  scopes: JsonSchema[],
  cursor?: string,
  allowHeaderParams = false,
) {
  const properties: JsonSchema = Object.create(null);
  const required: string[] = [];
  const missing = new Set(pathParameters(template));
  const path: Record<string, PathEncoding> = Object.create(null);
  const query: Record<string, FieldEncoding> = Object.create(null);
  const headerFields: Record<string, string> = Object.create(null);
  const headerExplode: Record<string, boolean> = Object.create(null);
  for (const param of parameters(doc, scopes, allowHeaderParams)) {
    const wireName = param.name as string;
    const pathParam = param.in === "path";
    const name = param.in === "query" && wireName === cursor ? "nextToken" : wireName;
    if (Object.hasOwn(properties, name)) invalidSpec(`Conflicting parameter "${name}"`);
    if (param.required === true) required.push(name);
    if (param.content !== undefined) {
      const content = record(param.content, "parameter content");
      const type = Object.keys(content)[0];
      if (
        param.in !== "query" ||
        param.schema !== undefined ||
        !type ||
        Object.keys(content).length !== 1 ||
        !isJsonType(type)
      )
        invalidSpec(`Unsupported parameter content for "${name}"`);
      properties[name] = translator.translate(record(content[type], type).schema);
      query[wireName] = { contentType: type };
      continue;
    }
    const field = record(translator.translate(param.schema), "parameter schema");
    if (pathParam) {
      if (!missing.delete(name) || param.required !== true)
        invalidSpec(`Expected a required path parameter matching "${name}"`);
      const style = param.style ?? "simple";
      if (
        !["simple", "label", "matrix"].includes(String(style)) ||
        (param.explode !== undefined && typeof param.explode !== "boolean") ||
        param.allowReserved === true
      )
        invalidSpec(`Invalid path style for "${name}"`);
      path[name] = { style: style as PathEncoding["style"], explode: param.explode === true };
      restrictField(translator.root, field, String(style), name);
    } else if (param.in === "header") {
      if (
        (param.style ?? "simple") !== "simple" ||
        (param.explode !== undefined && typeof param.explode !== "boolean") ||
        param.allowReserved === true
      )
        invalidSpec("Invalid header style for " + name);
      restrictField(translator.root, field, "simple", name);
      headerFields[name] = wireName;
      headerExplode[name] = param.explode === true;
    } else {
      const encoding = formEncoding(param, name);
      query[wireName] = encoding;
      restrictField(translator.root, field, encoding.style!, name);
    }
    if (typeof param.description === "string") field.description = param.description;
    properties[name] = field;
  }
  if (missing.size) invalidSpec(`Missing path parameter for ${template}`);
  return {
    properties,
    required,
    encoding: { path, query, headerExplode },
    headerFields: Object.keys(headerFields).length ? headerFields : undefined,
  };
}
