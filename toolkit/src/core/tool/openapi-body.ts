import { isJsonType, mimeType } from "../http/encoding.js";
import { isPlainRecord } from "./json.js";
import { invalidSpec, record, type OpenAPIDocuments } from "./openapi-documents.js";
import { formEncoding, restrictField } from "./openapi-parameters.js";
import { isXmlType, xmlEncoder } from "./openapi-xml.js";
import type { inputSchemas } from "./openapi-schema.js";
import { MULTIPART, URLENCODED, type BodyEncoding, type FormField } from "./rest-body.js";
import { schemasAtValue } from "./schema.js";
import type { JsonSchema } from "./types.js";
import { mediaType, uploadSchema } from "./upload.js";

function mediaTypes(value: unknown, key: string) {
  if (value === undefined) return [];
  if (typeof value !== "string") invalidSpec("Expected a media type for " + key);
  const types = value.split(",").map((t) => t.trim());
  for (const type of types) {
    const [name, ...params] = type.split(";");
    if (
      !name ||
      !mediaType.test(name) ||
      (params.length && (params.length !== 1 || !/^ *charset=utf-8$/i.test(params[0]!)))
    )
      invalidSpec("Unsupported media type for " + key);
  }
  return types;
}

function binaryMedia(type: string) {
  return /^(?:(?:image|audio|video)\/|application\/(?:octet-stream|pdf|zip)$)/.test(mimeType(type));
}

function binaryType(node: JsonSchema, types: string[]) {
  if (node.format === "binary" || node.contentEncoding === "binary") return true;
  if (
    node.contentEncoding !== undefined ||
    node.format === "byte" ||
    (node.type !== undefined && node.type !== "string")
  )
    return false;
  if (typeof node.contentMediaType === "string") return binaryMedia(node.contentMediaType);
  return types.length > 0 && types.every(binaryMedia) && !node.items && !node.$ref;
}

// A binary string becomes an upload object. String constraints cannot be
// applied to the filename or Base64 text without changing their meaning.
const fileMetadata = new Set([
  "$ref",
  "title",
  "description",
  "deprecated",
  "readOnly",
  "writeOnly",
  "default",
  "examples",
  "$comment",
  "type",
]);
function checkFileShape(root: JsonSchema, field: JsonSchema, array = false) {
  for (const node of schemasAtValue(root, field)) {
    for (const key of Object.keys(node)) {
      if (fileMetadata.has(key)) continue;
      if (array && ["items", "minItems", "maxItems", "uniqueItems"].includes(key)) continue;
      if (!array && ["format", "contentEncoding", "contentMediaType"].includes(key)) continue;
      invalidSpec("Unsupported upload schema keyword " + key);
    }
    if (node.type !== undefined && node.type !== (array ? "array" : "string"))
      invalidSpec("Unsupported upload type");
    if (node.format !== undefined && node.format !== "binary")
      invalidSpec("Unsupported file format");
    if (node.contentEncoding !== undefined && node.contentEncoding !== "binary")
      invalidSpec("Unsupported file encoding");
    if (node.contentMediaType !== undefined) mediaTypes(node.contentMediaType, "file");
  }
}

function fileField(root: JsonSchema, field: JsonSchema, types: string[]) {
  for (const node of schemasAtValue(root, field)) {
    if (binaryType(node, types)) {
      checkFileShape(root, field);
      return { array: undefined, type: node.contentMediaType };
    }
    if (isPlainRecord(node.items)) {
      for (const item of schemasAtValue(root, node.items)) {
        if (binaryType(item, types)) {
          checkFileShape(root, field, true);
          checkFileShape(root, node.items);
          return { array: node, type: item.contentMediaType };
        }
      }
    }
  }
}

function formFields(
  translator: ReturnType<typeof inputSchemas>,
  schema: JsonSchema,
  media: JsonSchema,
  isMultipart: boolean,
) {
  const { root } = translator;
  const settings = media.encoding === undefined ? {} : record(media.encoding, "body encoding");
  const fields: Record<string, FormField> = Object.create(null);
  const fileArrays = new Set<JsonSchema>();
  for (const node of schemasAtValue(root, schema)) {
    if (!isPlainRecord(node.properties)) continue;
    for (const [key, field] of Object.entries(node.properties)) {
      if (field === false) continue;
      const raw = Object.hasOwn(settings, key) ? record(settings[key], key) : {};
      const types = mediaTypes(raw.contentType, key);
      const file = isPlainRecord(field) ? fileField(root, field, types) : undefined;
      if (!types.length && file) types.push(...mediaTypes(file.type, key));
      if (raw.headers !== undefined || (!file && types.length > 1))
        invalidSpec("Unsupported part encoding for " + key);
      const contentType = types.length === 1 ? types[0] : undefined;
      const xml = contentType && isXmlType(contentType);
      if (
        !file &&
        contentType &&
        !isJsonType(contentType) &&
        !xml &&
        mimeType(contentType) !== "text/plain"
      )
        invalidSpec("Unsupported non-JSON part encoding for " + key);
      const styled =
        raw.style !== undefined || raw.explode !== undefined || raw.allowReserved !== undefined;
      let encoding: FormField = {};
      if (file) {
        if (!isMultipart || styled)
          invalidSpec("File fields require multipart/form-data without style overrides");
        if (file.array) fileArrays.add(file.array);
        else node.properties[key] = uploadSchema();
      } else if (xml) {
        if (!isMultipart || styled || !isPlainRecord(field))
          invalidSpec("XML parts require multipart/form-data and an object schema");
        // Each array item is a separate multipart part and owns its own root.
        const array = [...schemasAtValue(root, field, false)].find(
          (node) => node.items !== undefined || node.type === "array",
        );
        encoding.xml = xmlEncoder(
          translator,
          array ? record(array.items, "XML part items") : field,
        );
      } else if (styled || !isMultipart) {
        if ((contentType && styled) || (isMultipart && raw.allowReserved !== undefined))
          invalidSpec("Conflicting part encoding for " + key);
        encoding = formEncoding(raw, key);
        if (isPlainRecord(field) && !(contentType && isJsonType(contentType)))
          restrictField(root, field, encoding.style!, key);
      }
      if (
        isMultipart &&
        isPlainRecord(field) &&
        [...schemasAtValue(root, field)].some((n) => n.type === "array" || n.items !== undefined)
      ) {
        // Repeated parts have no representation for an empty collection.
        field.minItems = Math.max(1, typeof field.minItems === "number" ? field.minItems : 0);
      }
      if (Object.hasOwn(fields, key) && fields[key]?.file !== !!file)
        invalidSpec("Ambiguous file field " + key);
      fields[key] = {
        ...encoding,
        file: !!file,
        contentType,
        fileTypes: types.length > 1 ? types : undefined,
      };
    }
  }
  // Preserve array bounds on both the reference and its target. Wait until
  // every alias has been classified before replacing a shared item schema.
  for (const array of fileArrays) array.items = uploadSchema();
  for (const key of Object.keys(settings))
    if (!Object.hasOwn(fields, key)) invalidSpec("Unknown encoding field " + key);
  return fields;
}

export function compileBody(
  doc: OpenAPIDocuments,
  translator: ReturnType<typeof inputSchemas>,
  raw: unknown,
  choice?: string,
  xmlRoot?: string,
) {
  const request = doc.dereference(raw, "requestBody");
  const required = request.required === true;
  const content = record(request.content, "requestBody.content");
  const types = Object.keys(content);
  const contentType =
    choice ??
    (types.includes("application/json")
      ? "application/json"
      : types.length === 1
        ? types[0]
        : undefined);
  if (
    !contentType ||
    !Object.hasOwn(content, contentType) ||
    mediaTypes(contentType, "requestBody").length !== 1
  )
    invalidSpec("Select a declared request body contentType in overrides");
  const media = record(content[contentType], contentType);
  const encoding: BodyEncoding = { contentType };
  const mime = mimeType(contentType);
  const xml = isXmlType(contentType);
  if (xmlRoot !== undefined && !xml) invalidSpec("xmlRoot requires an XML request body");
  const form = mime === MULTIPART || mime === URLENCODED;
  if (!form && media.encoding !== undefined)
    invalidSpec("Only form bodies support per-field encoding");
  const source =
    media.schema === undefined && binaryMedia(mime)
      ? {}
      : doc.dereference(media.schema, "requestBody.schema");
  if (!form && !isJsonType(contentType)) {
    if (binaryType(source, [mime])) {
      if (xmlRoot !== undefined) invalidSpec("xmlRoot cannot override a binary request");
      if (media.schema !== undefined) {
        const original = record(translator.translate(media.schema), "file");
        checkFileShape(translator.root, original);
      }
      encoding.binary = true;
      return { schema: uploadSchema(), required, encoding, field: "file" };
    }
    if (mime === "text/plain" && source.type === "string")
      return { schema: translator.translate(media.schema), required, encoding, field: "body" };
    if (!xml) invalidSpec("Unsupported request body type " + contentType);
  }
  if ((source.type !== undefined && source.type !== "object") || source.nullable === true)
    invalidSpec("Expected an object request body");
  const declared = record(media.schema, "requestBody.schema");
  // Inline only the outer alias. Intermediate 3.1 references may have siblings.
  const value =
    Object.keys(declared).length === 1 && declared.$ref ? doc.target(declared) : declared;
  const schema = record(
    form ? translator.translateForm(value) : translator.translate(value),
    "requestBody.schema",
  );
  schema.type = "object";
  if (form) encoding.fields = formFields(translator, schema, media, mime === MULTIPART);
  if (xml) encoding.xml = xmlEncoder(translator, schema, xmlRoot, declared.$ref);
  return { schema, required, encoding, field: undefined };
}
