import { invalidField, mimeType } from "../http/encoding.js";
import { isPlainRecord } from "./json.js";
import { invalidSpec, record } from "./openapi-documents.js";
import type { inputSchemas } from "./openapi-schema.js";
import { schemasAtValue } from "./schema.js";
import type { JsonSchema } from "./types.js";

export function isXmlType(type: string) {
  const mime = mimeType(type);
  return mime === "application/xml" || mime === "text/xml" || mime.endsWith("+xml");
}

interface Element {
  name?: string;
  namespace?: string;
  prefix: string;
  attribute: boolean;
  wrapped: boolean;
  fields: Map<string, Element>;
  items?: Element;
}

const validName = /^[\p{L}_][\p{L}\p{M}\p{N}_.-]*$/u;
const plain: Element = { fields: new Map(), prefix: "", attribute: false, wrapped: false };
const xmlNamespace = "http://www.w3.org/XML/1998/namespace";

function text(value: unknown, key: string, attribute = false) {
  if (
    typeof value !== "string" &&
    typeof value !== "boolean" &&
    !(typeof value === "number" && Number.isFinite(value))
  )
    invalidField(key);
  const raw = String(value);
  for (const character of raw) {
    const code = character.codePointAt(0)!;
    if (
      (code < 32 && ![9, 10, 13].includes(code)) ||
      (code >= 0xd800 && code <= 0xdfff) ||
      code === 0xfffe ||
      code === 0xffff
    )
      invalidField(key);
  }
  const escaped = raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#xD;");
  return attribute
    ? escaped.replaceAll('"', "&quot;").replaceAll("\n", "&#xA;").replaceAll("\t", "&#x9;")
    : escaped;
}

function render(key: string, node: Element, value: unknown, scope: Map<string, string>): string {
  const list = Array.isArray(value);
  const entries = (bindings: Map<string, string>) =>
    (value as unknown[]).map((item) => render(key, node.items ?? plain, item, bindings)).join("");
  if (list && !node.wrapped) {
    if (!value.length) invalidField(key);
    return entries(scope);
  }
  const bindings = new Map(scope);
  const usedPrefixes = new Set<string>();
  let attributes = "";
  function qualify(name: string, element: Element) {
    if (!validName.test(name)) invalidField(key);
    const { prefix, namespace } = element;
    if (namespace && bindings.get(prefix) !== namespace) {
      if (usedPrefixes.has(prefix)) invalidField(key);
      bindings.set(prefix, namespace);
      attributes +=
        " xmlns" + (prefix ? ":" + prefix : "") + '="' + text(namespace, key, true) + '"';
    }
    if (prefix && !bindings.has(prefix)) invalidField(key);
    if (prefix) usedPrefixes.add(prefix);
    return prefix ? prefix + ":" + name : name;
  }
  const tag = qualify(node.name ?? key, node);
  let body = "";
  if (list) body = entries(bindings);
  else if (isPlainRecord(value)) {
    const names = new Set([...node.fields.keys(), ...Object.keys(value)]);
    const children: string[] = [];
    const used = new Set<string>();
    for (const name of names) {
      if (!Object.hasOwn(value, name) || value[name] === undefined) continue;
      const field = node.fields.get(name) ?? plain;
      if (!field.attribute) {
        children.push(name);
        continue;
      }
      const local = field.name ?? name;
      const attribute = qualify(local, field);
      const id = JSON.stringify([field.prefix ? bindings.get(field.prefix) : "", local]);
      if (used.has(id) || attribute === "xmlns") invalidField(name);
      used.add(id);
      attributes += " " + attribute + '="' + text(value[name], name, true) + '"';
    }
    for (const name of children)
      body += render(name, node.fields.get(name) ?? plain, value[name], bindings);
  } else body = text(value, key);
  const start = "<" + tag + attributes;
  return !body && (list || isPlainRecord(value))
    ? start + "/>"
    : start + ">" + body + "</" + tag + ">";
}

/** Compile only the wire metadata. References can be recursive while input data is finite. */
export function xmlEncoder(
  translator: ReturnType<typeof inputSchemas>,
  schema: JsonSchema,
  rootName?: string,
  ref?: unknown,
) {
  // A property may be constrained by several allOf branches. Cache by the
  // complete set of declarations so recursive properties terminate as well.
  const ids = new Map<JsonSchema, number>();
  const cache = new Map<string, Element>();
  function compile(rules: JsonSchema[]): Element {
    const nodes = [
      ...new Set(rules.flatMap((rule) => [...schemasAtValue(translator.root, rule, false)])),
    ];
    const id = nodes
      .map((node) => {
        if (!ids.has(node)) ids.set(node, ids.size);
        return ids.get(node);
      })
      .join(",");
    const existing = cache.get(id);
    if (existing) return existing;
    const meta: JsonSchema = Object.create(null);
    for (const node of nodes.toReversed()) {
      if (node.anyOf || node.oneOf) invalidSpec("XML variants require a custom adapter");
      const xml = translator.sources.get(node)?.xml;
      if (xml !== undefined) Object.assign(meta, record(xml, "xml"));
    }
    const { name, prefix = "", namespace, attribute = false, wrapped = false } = meta;
    if (
      (name !== undefined && (typeof name !== "string" || !validName.test(name))) ||
      typeof prefix !== "string" ||
      (prefix !== "" && !validName.test(prefix)) ||
      prefix === "xmlns" ||
      (namespace !== undefined &&
        (typeof namespace !== "string" ||
          !URL.canParse(namespace) ||
          /\s/.test(namespace) ||
          (prefix === "xml") !== (namespace === xmlNamespace) ||
          namespace === "http://www.w3.org/2000/xmlns/")) ||
      typeof attribute !== "boolean" ||
      typeof wrapped !== "boolean" ||
      (attribute && namespace && !prefix)
    )
      invalidSpec("Invalid XML element metadata");
    const element: Element = { name, prefix, namespace, attribute, wrapped, fields: new Map() };
    cache.set(id, element);
    const fields = new Map<string, JsonSchema[]>();
    const items: JsonSchema[] = [];
    for (const node of nodes) {
      if (isPlainRecord(node.items)) items.push(node.items);
      if (!isPlainRecord(node.properties)) continue;
      for (const [key, field] of Object.entries(node.properties)) {
        if (field === false) continue;
        const declarations = fields.get(key) ?? [];
        if (isPlainRecord(field)) declarations.push(field);
        fields.set(key, declarations);
      }
    }
    if (items.length) element.items = compile(items);
    for (const [key, declarations] of fields) {
      const child = declarations.length ? compile(declarations) : plain;
      if (!validName.test(child.name ?? key)) invalidSpec("Invalid XML field " + key);
      element.fields.set(key, child);
    }
    if (
      (attribute && (element.items || element.fields.size)) ||
      element.items?.attribute ||
      (wrapped && !element.items)
    )
      invalidSpec("Invalid XML attribute or array declaration");
    return element;
  }
  const root = compile([schema]);
  ref ??= translator.sources.get(schema)?.$ref;
  const component =
    typeof ref === "string" && ref.includes("#/")
      ? decodeURIComponent(ref.split("/").at(-1)!)
      : undefined;
  const name = rootName ?? root.name ?? component;
  if (
    !name ||
    !validName.test(name) ||
    root.attribute ||
    (root.prefix && !root.namespace && root.prefix !== "xml")
  )
    invalidSpec("XML bodies require a valid root name, use xml.name or xmlRoot");
  return (value: unknown) =>
    render(name, { ...root, name }, value, new Map([["xml", xmlNamespace]]));
}
