import {
  encodeFields,
  fieldOwners,
  formParts,
  invalidField,
  isJsonType,
  mimeType,
  type FieldEncoding,
} from "../http/encoding.js";
import { isPlainRecord } from "./json.js";
import { multipartWriter, streamBody } from "./upload-body.js";
import { uploadValue, type UploadSource } from "./upload.js";

export const MULTIPART = "multipart/form-data";
export const URLENCODED = "application/x-www-form-urlencoded";

export interface FormField extends FieldEncoding {
  xml?: (value: unknown) => string;
  file?: boolean;
  fileTypes?: readonly string[];
}
export interface BodyEncoding {
  contentType: string;
  xml?: (value: unknown) => string;
  binary?: boolean;
  fields?: Readonly<Record<string, FormField>>;
}

function pointer(key: string) {
  return `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}` as const;
}

export function filePointers(encoding?: BodyEncoding, bodyField?: string) {
  if (encoding?.binary) return [pointer(bodyField ?? "file")];
  return Object.entries(encoding?.fields ?? {})
    .filter(([, field]) => field.file)
    .map(([key]) => (bodyField ? (`${pointer(bodyField)}${pointer(key)}` as const) : pointer(key)));
}

// Aligned quartets allow previews to measure the decoded length without
// materializing bytes and multipart uploads to decode one chunk at a time.
function base64Source(text: string): UploadSource {
  return {
    size: Buffer.byteLength(text, "base64"),
    check() {},
    async read(offset, length) {
      const start = Math.floor(offset / 3);
      const end = Math.ceil((offset + length) / 3);
      const bytes = Buffer.from(text.slice(start * 4, end * 4), "base64");
      return bytes.subarray(offset % 3, (offset % 3) + length);
    },
  };
}

function multipart(
  body: Record<string, unknown>,
  fields: BodyEncoding["fields"],
  headers: Record<string, string> | "preview",
) {
  const data = multipartWriter(headers === "preview" ? {} : headers);
  const claim = fieldOwners();
  for (const [key, value] of Object.entries(body)) {
    const field = fields && Object.hasOwn(fields, key) ? fields[key] : undefined;
    const type = field?.contentType;
    if (field?.style) {
      for (const [name, atoms, separator] of formParts(key, value, field)) {
        if (separator && atoms.some((atom) => atom.includes(separator))) invalidField(key);
        claim(key, name);
        data.append(name, atoms.join(separator));
      }
      continue;
    }
    if (Array.isArray(value) && !value.length) invalidField(key);
    claim(key, key);
    for (const item of Array.isArray(value) ? value : [value]) {
      if (field?.xml) {
        const xml = field.xml(item);
        data.append(key, xml, type, "blob");
      } else if (field?.file) {
        const file = uploadValue(key, item);
        const choices = field.fileTypes;
        const selected = file.contentType ?? choices?.[0];
        if (choices?.length && selected && !choices.includes(selected)) invalidField(key);
        data.append(
          key,
          file.source ?? base64Source(file.base64),
          type ?? selected ?? "application/octet-stream",
          file.filename,
        );
      } else if ((type && isJsonType(type)) || (!type && typeof item === "object")) {
        data.append(key, JSON.stringify(item), type ?? "application/json", "blob");
      } else if (typeof item === "object") invalidField(key);
      else if (type && type !== "text/plain") {
        data.append(key, String(item), type, "blob");
      } else data.append(key, String(item));
    }
  }
  return data.finish();
}

/** Validate previews with the same encoders without materializing file bytes. */
export function encodeBody(
  body: unknown,
  encoding: BodyEncoding | undefined,
  headers: Record<string, string> | "preview",
) {
  if (!encoding || body === undefined) return body;
  const { contentType, fields, binary } = encoding;
  const mime = mimeType(contentType);
  const preview = headers === "preview";
  if (!preview && mime !== MULTIPART) headers["content-type"] = contentType;
  if (encoding.xml) return encoding.xml(body);
  if (binary) {
    const file = uploadValue("file", body);
    if (preview) return streamBody([file.source ?? base64Source(file.base64)], {});
    return file.source ? streamBody([file.source], headers) : Buffer.from(file.base64, "base64");
  }
  if (mime === MULTIPART || mime === URLENCODED) {
    if (!isPlainRecord(body)) invalidField("body");
    return mime === MULTIPART ? multipart(body, fields, headers) : encodeFields(body, fields);
  }
  return body;
}
