import { ValidationError } from "../errors/index.js";

export interface FieldEncoding {
  style?: "form" | "spaceDelimited" | "pipeDelimited" | "deepObject";
  explode?: boolean;
  allowReserved?: boolean;
  contentType?: string;
}

export type FieldEncodings = Readonly<Record<string, FieldEncoding>>;
export type PathEncoding = { style: "simple" | "label" | "matrix"; explode: boolean };

export function invalidField(key: string): never {
  throw new ValidationError({
    subtype: "invalid_argument",
    message: `Cannot encode field "${key}"`,
    details: { param: key },
  });
}

function scalar(value: unknown, key: string): string {
  if (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return String(value);
  return invalidField(key);
}

export function mimeType(type: string) {
  return type.split(";", 1)[0]!.trim().toLowerCase();
}
export function isJsonType(type: string) {
  const mime = mimeType(type);
  return mime === "application/json" || mime.endsWith("+json");
}

type Part = [name: string, atoms: string[], separator?: string];

/** Keep structural separators distinct from the delimiters inside an atom. */
export function formParts(key: string, value: unknown, encoding?: FieldEncoding): Part[] {
  if (!encoding) {
    const items = Array.isArray(value) ? value : [value];
    return items
      .filter((v) => v != null)
      .map((v) => [key, [typeof v === "object" ? JSON.stringify(v) : String(v)]]);
  }
  const { style = "form", explode = style === "form", contentType } = encoding;
  if (contentType && isJsonType(contentType)) return [[key, [JSON.stringify(value)]]];
  const separator = style === "pipeDelimited" ? "|" : style === "spaceDelimited" ? " " : ",";
  if (Array.isArray(value)) {
    const atoms = value.map((v) => scalar(v, key));
    return explode ? atoms.map((v) => [key, [v]]) : [[key, atoms, separator]];
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value).map(([k, v]) => [k, scalar(v, key)] as const);
    if (style === "deepObject") return entries.map(([k, v]) => [key + "[" + k + "]", [v]]);
    if (explode) return entries.map(([k, v]) => [k, [v]]);
    return [[key, entries.flat(), separator]];
  }
  return [[key, [scalar(value, key)]]];
}

export function encodeFormComponent(value: string): string {
  return new URLSearchParams({ x: value }).toString().slice(2);
}

function queryAtom(value: string, reserved?: boolean, separator?: string) {
  if (!reserved) return encodeFormComponent(value);
  // Preserve URI syntax without creating extra query parameters or fragments.
  return encodeFormComponent(value).replace(/%([\da-f]{2})/gi, (match, hex) => {
    const c = String.fromCharCode(parseInt(hex, 16));
    return ":/?@!$'()*,;".includes(c) && c !== separator ? c : match;
  });
}

/** Different inputs cannot claim the same wire name after object expansion. */
export function fieldOwners() {
  const owners = new Map<string, string>();
  return (key: string, name: string) => {
    const owner = owners.get(name);
    if (owner !== undefined && owner !== key) invalidField(name);
    owners.set(name, key);
  };
}

export function encodeFields(input: Record<string, unknown>, fields?: FieldEncodings) {
  const pairs: string[] = [];
  const claim = fieldOwners();
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    const field = fields && Object.hasOwn(fields, key) ? fields[key] : undefined;
    for (const [param, atoms, separator] of formParts(key, value, field)) {
      if (separator === "|" && atoms.some((atom) => atom.includes("|"))) invalidField(key);
      claim(key, param);
      const delimiter = separator === " " ? "%20" : separator === "|" ? "%7C" : ",";
      pairs.push(
        encodeFormComponent(param) +
          "=" +
          atoms.map((v) => queryAtom(v, field?.allowReserved, separator)).join(delimiter),
      );
    }
  }
  return pairs.join("&");
}

/** Encode each atom before expanding simple, label and matrix syntax. */
export function pathValue(key: string, value: unknown, encoding?: PathEncoding): string {
  function atom(v: unknown) {
    // JSON and MCP may already have rounded the ID before the URL is built.
    if (
      typeof v === "number" &&
      (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v)))
    ) {
      throw new ValidationError({
        subtype: "invalid_path_param",
        message: `Path parameter "${key}" cannot be represented reliably as a number`,
        hint: "Use a string schema and supply large identifiers as strings",
        details: { param: key },
      });
    }
    const text = ["string", "number", "boolean"].includes(typeof v) ? String(v) : "";
    if (
      !text ||
      text === "." ||
      text === ".." ||
      text.includes("/") ||
      text.includes("\\") ||
      hasControlChars(text)
    ) {
      throw new ValidationError({
        subtype: "invalid_path_param",
        message: `Invalid path parameter "${key}"`,
        details: { param: key },
      });
    }
    const escaped = encodeURIComponent(text);
    return label && explode && typeof value === "object" ? escaped.replaceAll(".", "%2E") : escaped;
  }
  const { style = "simple", explode = false } = encoding ?? {};
  const matrix = style === "matrix";
  const label = style === "label";
  const prefix = matrix ? ";" + encodeURIComponent(key) + "=" : label ? "." : "";
  const separator = label && explode ? "." : ",";
  if (encoding && Array.isArray(value)) {
    if (!value.length) invalidField(key);
    return prefix + value.map(atom).join(matrix && explode ? prefix : separator);
  }
  if (encoding && value && typeof value === "object") {
    const entries = Object.entries(value).map(([k, v]) => [atom(k), atom(v)]);
    if (!entries.length) invalidField(key);
    if (matrix && explode) return entries.map(([k, v]) => ";" + k + "=" + v).join("");
    return prefix + entries.map(([k, v]) => k + (explode ? "=" : ",") + v).join(separator);
  }
  return prefix + atom(value);
}

export function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
