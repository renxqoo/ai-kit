import { toKebabCase, isInputHeader } from "./contract.js";
import { InternalError } from "../errors/index.js";
import type { HttpMethod } from "../http/types.js";
import {
  defineHttpService,
  type HttpServiceOperation,
  type HttpServiceAuth,
  type HttpServiceOptions,
} from "./http-service.js";
import { assertNoUnsafeKeys, isPlainRecord } from "./json.js";
import { inputSchemas } from "./openapi-schema.js";
import { invalidSpec, record, OpenAPIDocuments, type OpenAPISource } from "./openapi-documents.js";
import { compileBody } from "./openapi-body.js";
import { compileParameters } from "./openapi-parameters.js";
import type { JsonSchema, RegisteredLocalTool } from "./types.js";

export interface OpenAPIOperationOptions extends Omit<
  HttpServiceOperation,
  "method" | "path" | "input" | "inputSchema" | "payload" | "query" | "bodyField" | "encoding"
> {
  /** Local name before the service namespace is applied. */
  name?: string;
  /** Pick a declared request media type when the operation offers several. */
  contentType?: string;
  /** Root element for an XML request, overriding xml.name or the component name. */
  xmlRoot?: string;
}

export type OpenAPISecurity =
  | { authType: "none" }
  | { authType: "basic" | "bearer" | "oauth" }
  | { authType: "apiKey"; apiKeyHeader: string }
  | { authType: "query"; apiKeyQuery: string }
  | { authType: "cookie"; cookieName: string };

function security(doc: OpenAPIDocuments, operation: JsonSchema): OpenAPISecurity[] | undefined {
  const requirements = operation.security === undefined ? doc.root.security : operation.security;
  if (requirements === undefined) return;
  if (!Array.isArray(requirements)) invalidSpec("Expected an array of security requirements");
  const choices: OpenAPISecurity[] = [];
  for (const requirement of requirements) {
    if (!isPlainRecord(requirement)) invalidSpec("Invalid security requirement");
    const names = Object.keys(requirement);
    if (!names.length) {
      choices.push({ authType: "none" });
      continue;
    }
    // Each list item is an alternative. Never weaken a conjunction to one of its components.
    if (names.length !== 1) continue;
    const key = names[0]!;
    const definitions = record(
      record(doc.root.components, "components").securitySchemes,
      "securitySchemes",
    );
    if (!Object.hasOwn(definitions, key) || !Array.isArray(requirement[key]))
      invalidSpec("Unknown or invalid security requirement " + key);
    const scheme = doc.dereference(definitions[key], "security scheme");
    if (scheme.type === "http") {
      const method = String(scheme.scheme).toLowerCase();
      if (method === "basic" || method === "bearer") choices.push({ authType: method });
    } else if (scheme.type === "oauth2" || scheme.type === "openIdConnect")
      choices.push({ authType: "oauth" });
    else if (
      scheme.type === "apiKey" &&
      typeof scheme.name === "string" &&
      /^[\w.-]+$/.test(scheme.name)
    ) {
      if (
        scheme.in === "header" &&
        (isInputHeader(scheme.name) || /^authorization$/i.test(scheme.name))
      )
        choices.push({ authType: "apiKey", apiKeyHeader: scheme.name });
      if (scheme.in === "query") choices.push({ authType: "query", apiKeyQuery: scheme.name });
      if (scheme.in === "cookie") choices.push({ authType: "cookie", cookieName: scheme.name });
    }
  }
  if (requirements.length && !choices.length)
    invalidSpec("No supported security alternative. Combined schemes require a custom SDK binding");
  return choices;
}

export interface OpenAPIOptions
  extends Omit<HttpServiceOptions, "baseUrl" | "operations">, OpenAPISource {
  /** Exact, case-sensitive operation IDs, in the desired registration order. */
  include: readonly string[];
  /** Opt in to non-privileged OpenAPI header parameters. */
  allowHeaderParams?: boolean;
  baseUrl?: string;
  overrides?: Readonly<Record<string, OpenAPIOperationOptions>>;
}

interface Endpoint {
  method: HttpMethod;
  path: string;
  item: JsonSchema;
  operation: JsonSchema;
}

function select(doc: OpenAPIDocuments, include: readonly string[] | null) {
  if (
    include !== null &&
    (!Array.isArray(include) ||
      !include.length ||
      include.some((id) => typeof id !== "string" || !id.trim()) ||
      new Set(include).size !== include.length)
  )
    invalidSpec("include must list distinct, nonempty operation IDs");
  const wanted = include === null ? null : new Set(include);
  const found = new Map<string, Endpoint>();
  const external: [string, unknown][] = [];
  function inspect(path: string, raw: unknown, optional = false) {
    let item: JsonSchema;
    try {
      item = doc.dereference(raw, path);
    } catch (error) {
      // A locally complete selection can work without an unavailable external
      // path. Resolved paths must still participate in the duplicate check.
      if (optional && error instanceof InternalError && error.subtype === "invalid_openapi") return;
      throw error;
    }
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) {
      const operation = item[method.toLowerCase()];
      if (
        !isPlainRecord(operation) ||
        typeof operation.operationId !== "string" ||
        (wanted && !wanted.has(operation.operationId))
      )
        continue;
      if (found.has(operation.operationId))
        invalidSpec(`Duplicate operationId "${operation.operationId}"`);
      found.set(operation.operationId, { method, path, item, operation });
    }
  }
  for (const [path, raw] of Object.entries(record(doc.root.paths, "paths"))) {
    if (!path.startsWith("/")) continue;
    if (isPlainRecord(raw) && typeof raw.$ref === "string" && !raw.$ref.startsWith("#"))
      external.push([path, raw]);
    else inspect(path, raw);
  }
  const localComplete = wanted !== null && found.size === wanted.size;
  for (const [path, raw] of external) inspect(path, raw, localComplete);
  return (include ?? [...found.keys()]).map((id) => ({
    id,
    endpoint: found.get(id) ?? invalidSpec(`Unknown or unsupported operationId "${id}"`),
  }));
}

/** Enumerate import candidates without changing the explicit allowlist of fromOpenAPI. */
export function inspectOpenAPI(spec: string, include?: readonly string[]) {
  const doc = new OpenAPIDocuments({ spec });
  const selected = select(doc, include ?? null);
  if (!selected.length) invalidSpec("No supported operations with operationId found");
  return selected.map(({ id, endpoint: { method, path } }) => ({ id, method, path }));
}

function requestSchema(
  doc: OpenAPIDocuments,
  endpoint: Endpoint,
  pagination: HttpServiceOptions["pagination"],
  contentType?: string,
  xmlRoot?: string,
  allowHeaderParams = false,
) {
  const { method, path, operation } = endpoint;
  const translator = inputSchemas(doc);
  const { properties, required, encoding, headerFields } = compileParameters(
    doc,
    translator,
    path,
    [endpoint.item, operation],
    method === "GET" && pagination ? pagination.cursor : undefined,
    allowHeaderParams,
  );
  const input = () =>
    translator.finish({ type: "object", properties, required, additionalProperties: false });
  if (operation.requestBody === undefined) {
    if (contentType !== undefined || xmlRoot !== undefined)
      invalidSpec("No request body for the selected encoding");
    return {
      inputSchema: input(),
      encoding,
      ...(headerFields ? { headerFields } : {}),
      payload: "query" as const,
    };
  }
  if (method === "GET") invalidSpec("GET request bodies are unsupported");
  const body = compileBody(doc, translator, operation.requestBody, contentType, xmlRoot);
  const binding = {
    payload: "body" as const,
    encoding: { ...encoding, body: body.encoding },
    ...(headerFields ? { headerFields } : {}),
  };
  // Required objects with no other inputs expose their fields as ordinary CLI flags.
  if (!body.field && body.required && !Object.keys(properties).length) {
    return { ...binding, inputSchema: translator.finish(record(body.schema, "body")) };
  }
  const bodyField = body.field ?? "body";
  if (Object.hasOwn(properties, bodyField))
    invalidSpec("Parameter conflicts with request body field " + bodyField);
  properties[bodyField] = body.schema;
  if (body.required) required.push(bodyField);
  return { ...binding, bodyField, inputSchema: input() };
}

function serverUrl(
  options: OpenAPIOptions,
  doc: OpenAPIDocuments,
  endpoint: Endpoint,
  override?: OpenAPIOperationOptions,
) {
  if (options.baseUrl !== undefined) return options.baseUrl;
  if (options.auth || options.headers || override?.headers)
    invalidSpec("Set baseUrl explicitly when supplying credentials or headers");
  const servers = endpoint.operation.servers ?? endpoint.item.servers ?? doc.root.servers;
  const url = Array.isArray(servers) ? servers[0]?.url : undefined;
  if (typeof url !== "string" || /[{}]/.test(url))
    invalidSpec("Supply baseUrl or a concrete HTTP server URL");
  return url;
}

/** Compile selected operations into ordinary HTTP services. No remote documents are fetched. */
export function fromOpenAPI(options: OpenAPIOptions): RegisteredLocalTool[] {
  return compileOpenAPI(options);
}

export function compileOpenAPI(
  options: OpenAPIOptions,
  onServer?: (url: string) => void,
  authForOperation?: (
    name: string,
    choices: OpenAPISecurity[] | undefined,
    baseUrl: string,
  ) => HttpServiceAuth | undefined,
): RegisteredLocalTool[] {
  const { spec, baseDir, resolveDocument, include, overrides, allowHeaderParams, ...settings } =
    options;
  if (!Array.isArray(include)) invalidSpec("include must list distinct, nonempty operation IDs");
  const doc = new OpenAPIDocuments({ spec, baseDir, resolveDocument });
  const selected = select(doc, include);
  for (const key of Object.keys(overrides ?? {}))
    if (!include.includes(key)) invalidSpec(`Override for unselected operation "${key}"`);
  const names = new Set<string>();
  return selected.flatMap(({ id, endpoint }) => {
    const override = overrides && Object.hasOwn(overrides, id) ? overrides[id] : undefined;
    const key = override?.name ?? toKebabCase(id);
    if (names.has(key)) invalidSpec(`Duplicate tool name "${key}". Choose a name in overrides`);
    names.add(key);
    const { method, path, operation } = endpoint;
    const description = operation.summary ?? operation.description;
    const binding = requestSchema(
      doc,
      endpoint,
      override?.pagination ?? settings.pagination,
      override?.contentType,
      override?.xmlRoot,
      allowHeaderParams === true,
    );
    assertNoUnsafeKeys(binding.inputSchema);
    const baseUrl = serverUrl(options, doc, endpoint, override);
    onServer?.(baseUrl);
    return defineHttpService({
      ...settings,
      auth: authForOperation
        ? authForOperation(
            settings.name ? settings.name + "." + key : key,
            security(doc, operation),
            baseUrl,
          )
        : settings.auth,
      baseUrl,
      operations: {
        [key]: {
          description: typeof description === "string" ? description : id,
          ...override,
          method,
          path,
          ...binding,
        },
      },
    });
  });
}
