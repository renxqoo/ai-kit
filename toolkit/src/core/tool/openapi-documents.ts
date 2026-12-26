import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import { InternalError } from "../errors/index.js";
import { isPlainRecord, MAX_DEPTH } from "./json.js";
import { isSchemaNode, resolveSchemaRef, type SchemaNode } from "./schema.js";
import type { JsonSchema } from "./types.js";

export interface OpenAPISource {
  /** A parsed object, local JSON/YAML path or URL. Remote URLs require resolveDocument. */
  spec: object | string | URL;
  /** Location of an in-memory document for resolving relative files. */
  baseDir?: string;
  /** Supply parsed documents by absolute URL, without the fragment. No implicit network I/O. */
  resolveDocument?: (url: URL) => unknown;
}

export function invalidSpec(message: string): never {
  throw new InternalError({ subtype: "invalid_openapi", message });
}

export function record(value: unknown, label: string): JsonSchema {
  if (!isPlainRecord(value)) invalidSpec(`Expected an object for ${label}`);
  return value;
}

interface Resource {
  url?: URL;
  root: SchemaNode;
}

function readLocal(url: URL) {
  try {
    const text = readFileSync(url, "utf8");
    return url.pathname.toLowerCase().endsWith(".json")
      ? JSON.parse(text)
      : parseYaml(text, { maxAliasCount: 100 });
  } catch (cause) {
    throw new InternalError({
      subtype: "invalid_openapi",
      message: `Cannot read OpenAPI document ${url.pathname}`,
      cause,
    });
  }
}

/** One import owns one cache. Resolve each pointer against the document that
 * contains its reference, including local pointers inside another file. */
export class OpenAPIDocuments {
  readonly root: JsonSchema;
  private readonly documents = new Map<string, Resource>();
  private readonly owners = new WeakMap<object, Resource>();
  private readonly loader?: OpenAPISource["resolveDocument"];

  constructor({ spec, baseDir, resolveDocument }: OpenAPISource) {
    this.loader = resolveDocument;
    const source =
      typeof spec === "string" ? pathToFileURL(spec) : spec instanceof URL ? spec : undefined;
    const url = source ?? (baseDir ? pathToFileURL(resolve(baseDir) + sep) : undefined);
    this.root = record(source ? this.load(source, true) : spec, "OpenAPI document");
    if (typeof this.root.openapi !== "string" || !/^3\.[01]\.\d+$/.test(this.root.openapi))
      invalidSpec("Expected OpenAPI 3.0 or 3.1");
    this.index(this.root, url);
  }

  private load(url: URL, allowLocal: boolean) {
    const supplied = this.loader?.(new URL(url));
    if (supplied !== undefined) return supplied;
    if (allowLocal && url.protocol === "file:") return readLocal(url);
    invalidSpec("Provide resolveDocument for external URLs");
  }

  private index(value: unknown, url?: URL): Resource {
    if (!isSchemaNode(value)) invalidSpec("Expected a JSON or YAML schema document");
    const resource = { root: value, url };
    if (url) this.documents.set(url.href, resource);
    const pending: unknown[] = [value];
    while (pending.length) {
      const entry = pending.pop();
      if (!entry || typeof entry !== "object" || this.owners.has(entry)) continue;
      this.owners.set(entry, resource);
      for (const child of Object.values(entry))
        if (child && typeof child === "object") pending.push(child);
    }
    return resource;
  }

  target(node: JsonSchema): SchemaNode {
    const ref = node.$ref;
    const owner = this.owners.get(node);
    if (!owner || typeof ref !== "string")
      invalidSpec("Expected a string reference in an OpenAPI document");
    let resource = owner;
    const hash = ref.indexOf("#");
    const location = hash < 0 ? ref : ref.slice(0, hash);
    const pointer = hash < 0 ? "#" : ref.slice(hash);
    if (location) {
      let url: URL;
      try {
        url = new URL(location, owner.url);
      } catch {
        invalidSpec("Relative schema references need a document path or baseDir");
      }
      resource =
        this.documents.get(url.href) ??
        this.index(this.load(url, owner.url?.protocol === "file:"), url);
    }
    const result =
      pointer === "#"
        ? resource.root
        : typeof resource.root === "boolean"
          ? null
          : resolveSchemaRef(resource.root, pointer);
    if (result === null) invalidSpec(`Unresolved OpenAPI reference "${ref}"`);
    return result;
  }

  dereference(value: unknown, label: string): JsonSchema {
    const seen = new Set<JsonSchema>();
    let node = record(value, label);
    while (node.$ref !== undefined) {
      if (seen.size >= MAX_DEPTH) invalidSpec("OpenAPI reference chain exceeds the maximum depth");
      if (seen.has(node)) invalidSpec(`Cyclic OpenAPI reference in ${label}`);
      seen.add(node);
      node = record(this.target(node), label);
    }
    return node;
  }
}
