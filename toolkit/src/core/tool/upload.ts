import { invalidField } from "../http/encoding.js";
import { isPlainRecord } from "./json.js";
import type { JsonSchema } from "./types.js";

const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const localUploads = new WeakSet<JsonSchema>();
const filename = /^(?!\.{1,2}$)[^/\\\p{Cc}]+$/u;
export const mediaType = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/u;
// Repeating a group for every quartet can overflow the JS regexp stack on large files.
const alphabet = /^[A-Za-z0-9+/]*={0,2}$/u;
const maxLength = 4 * Math.ceil(MAX_UPLOAD_BYTES / 3);

export function uploadSchema() {
  const schema = {
    type: "object",
    description: "Upload with filename and padded Base64 data. Local CLI flags also accept @path.",
    required: ["filename", "base64"],
    additionalProperties: false,
    properties: {
      filename: { type: "string", minLength: 1, pattern: filename.source },
      base64: { type: "string", contentEncoding: "base64", maxLength, pattern: alphabet.source },
      contentType: { type: "string", pattern: mediaType.source },
    },
  };
  localUploads.add(schema);
  return schema;
}

// Only registrations created in this process can opt a CLI flag into reading a file.
export function isUploadSchema(schema: JsonSchema) {
  return localUploads.has(schema);
}

export function copyUploadMarker(from: JsonSchema, to: JsonSchema) {
  if (localUploads.has(from)) localUploads.add(to);
}

export interface UploadSource {
  size: number;
  check(): void;
  read(offset: number, length: number): Promise<Uint8Array>;
}

const sources = new WeakMap<object, UploadSource>();

export function localUpload(name: string, contentType: string | undefined, source: UploadSource) {
  if (!filename.test(name) || (contentType !== undefined && !mediaType.test(contentType)))
    invalidField("file");
  const value = Object.freeze({ filename: name, ...(contentType ? { contentType } : {}) });
  sources.set(value, source);
  return value;
}

export function isLocalUpload(value: unknown) {
  return typeof value === "object" && value !== null && sources.has(value);
}

// structuredClone copies JSON metadata but cannot transfer a file capability.
// Reattach only references held by the caller, never a path supplied as data.
export function copyLocalUpload(original: object, copy: object) {
  const source = sources.get(original);
  if (source) sources.set(Object.freeze(copy), source);
}

export function uploadValue(key: string, value: unknown) {
  if (!isPlainRecord(value)) invalidField(key);
  const { base64, filename: name, contentType } = value;
  const source = sources.get(value);
  if (source) {
    source.check();
    return { filename: name as string, contentType: contentType as string | undefined, source };
  }
  if (
    typeof name !== "string" ||
    !filename.test(name) ||
    (contentType !== undefined &&
      (typeof contentType !== "string" || !mediaType.test(contentType))) ||
    typeof base64 !== "string" ||
    base64.length > maxLength ||
    base64.length % 4 !== 0 ||
    !alphabet.test(base64)
  )
    invalidField(key);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  // Unused low bits of the final symbol must be zero for canonical Base64.
  if (
    (base64.length / 4) * 3 - padding > MAX_UPLOAD_BYTES ||
    (padding === 1 && !"AEIMQUYcgkosw048".includes(base64.at(-2)!)) ||
    (padding === 2 && !"AQgw".includes(base64.at(-3)!))
  )
    invalidField(key);
  return { base64, filename: name, contentType };
}
