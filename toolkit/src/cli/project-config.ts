import { readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import { ValidationError } from "../core/errors/index.js";
import { assertNoUnsafeKeys } from "../core/tool/json.js";
import { toKebabCase, isSafeRemotePath, isInputHeader } from "../core/tool/contract.js";
import { serviceUrl } from "../core/tool/http-service.js";
import { inspectOpenAPI } from "../core/tool/openapi.js";
import { pathParameters } from "../core/tool/rest.js";

const MAX_CONFIG_BYTES = 1024 * 1024;
const text = z.string().min(1);
const url = text.refine((value) => {
  try {
    serviceUrl(value);
    return true;
  } catch {
    return false;
  }
});
const names = z.array(text);
const schema = z.record(z.string(), z.unknown());
const pagination = z.union([
  z.literal(false),
  z.strictObject({ cursor: text, items: text, nextToken: text }),
]);
const timeoutMs = z.int().positive().max(2_147_483_647).optional();
const headerName = z.string().regex(/^[A-Za-z0-9-]+$/);
const settings = {
  timeoutMs,
  responseType: z.enum(["json", "text", "bytes"]).optional(),
  includeResponseHeaders: z.boolean().optional(),
  retries: z.int().nonnegative().optional(),
  pagination: pagination.optional(),
};
const input = {
  ...settings,
  description: text.optional(),
  positionalArgs: names.optional(),
  inputSchema: schema.optional(),
  payload: z.enum(["query", "body"]).optional(),
  query: names.optional(),
  headerFields: z.record(text, headerName).optional(),
  bodyField: text.optional(),
};
const operation = z.strictObject({
  ...input,
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: text,
});
const override = z.union([z.literal(false), operation.partial()]);
const masks = z
  .array(z.custom<`/${string}`>((v) => typeof v === "string" && v.startsWith("/")))
  .optional();
const resource = z.strictObject({
  ...settings,
  name: text,
  path: text,
  baseUrl: url.optional(),
  sensitiveFields: masks,
  schema,
  idField: text.optional(),
  operations: z
    .strictObject({
      list: override.optional(),
      get: override.optional(),
      create: override.optional(),
      update: override.optional(),
      delete: override.optional(),
    })
    .optional(),
});
const service = z.strictObject({
  ...settings,
  name: text,
  baseUrl: url.optional(),
  sensitiveFields: masks,
  operations: z.record(text, operation),
});
const openapi = z.strictObject({
  ...settings,
  name: text.optional(),
  spec: text,
  allowHeaderParams: z.boolean().optional(),
  include: names.min(1),
  baseUrl: url.optional(),
  sensitiveFields: masks,
  overrides: z
    .record(
      text,
      z.strictObject({
        ...settings,
        name: text.optional(),
        positionalArgs: names.optional(),
        description: text.optional(),
        contentType: text.optional(),
        xmlRoot: text.optional(),
      }),
    )
    .optional(),
});
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const endpointPath = text.refine(isSafeRemotePath);
const authHeader = headerName.refine(
  (name) => isInputHeader(name) || /^(authorization|cookie)$/i.test(name),
);
const authEndpoint = z.strictObject({
  path: endpointPath,
  method: z.enum(["POST", "PUT", "DELETE"]).optional(),
  encoding: z.enum(["json", "form"]).optional(),
  body: z.record(text, z.unknown()).optional(),
  headers: z.record(authHeader, z.string()).optional(),
  tokenPath: text.optional(),
  refreshTokenPath: text.optional(),
  expiresInPath: text.optional(),
  expiresAtPath: text.optional(),
  subjectPath: text.optional(),
});
const oauthConfig = z.strictObject({
  issuer: z.url().optional(),
  resource: z.url().optional(),
  clientId: text.optional(),
  clientSecretEnv: envName.optional(),
  scopes: names.optional(),
  flow: z.enum(["authorization_code", "device", "client_credentials"]).optional(),
  endpoints: z
    .strictObject({
      tokenEndpoint: z.url(),
      authorizationEndpoint: z.url().optional(),
      deviceAuthorizationEndpoint: z.url().optional(),
      registrationEndpoint: z.url().optional(),
      revocationEndpoint: z.url().optional(),
      userInfoEndpoint: z.url().optional(),
    })
    .optional(),
});
const target = {
  baseUrl: url,
  tokenEnv: envName.optional(),
  usernameEnv: envName.optional(),
  passwordEnv: envName.optional(),
  authType: z.enum(["bearer", "apiKey", "query", "basic", "cookie", "oauth", "custom"]).optional(),
  cookieName: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+$/)
    .optional(),
  authHeaders: z.record(authHeader, text).optional(),
  authStorage: z.enum(["file", "keychain"]).optional(),
  refreshSkewMs: z.int().nonnegative().optional(),
  login: authEndpoint.optional(),
  refresh: authEndpoint.optional(),
  logout: authEndpoint.optional(),
  oauth: oauthConfig.optional(),
  apiKeyHeader: authHeader.optional(),
  apiKeyQuery: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+$/)
    .optional(),
  headers: z.record(headerName, z.string().regex(/^[\x20-\x7e]*$/)).optional(),
  timeoutMs,
  healthPath: endpointPath.optional(),
};
const config = z.strictObject({
  ...target,
  baseUrl: url.optional(),
  defaultEnv: text.optional(),
  mcp: z
    .strictObject({
      name: z
        .string()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
        .optional(),
      mode: z.enum(["adaptive", "direct", "meta"]).optional(),
      adaptiveThreshold: z.int().nonnegative().optional(),
      instructions: text.optional(),
    })
    .optional(),
  environments: z.record(text, z.strictObject(target)).optional(),
  resources: z.array(resource).optional(),
  services: z.array(service).optional(),
  openapi: z.array(openapi).optional(),
});

export type ProjectTarget = Pick<ProjectConfig, keyof typeof target>;
export type ProjectConfig = z.infer<typeof config>;
export function invalidConfig(message: string): never {
  throw new ValidationError({ subtype: "invalid_config", message });
}

export function readConfig(path: string) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES)
    invalidConfig("Expected a config file up to 1 MiB");
  return parseConfig(path, readFileSync(path, "utf8"));
}

export function parseConfig(path: string, source: string) {
  if (Buffer.byteLength(source) > MAX_CONFIG_BYTES)
    invalidConfig("Expected a config file up to 1 MiB");
  const yaml = /\.ya?ml$/i.test(path);
  const document = parseDocument(source, { schema: yaml ? "core" : "json", prettyErrors: false });
  if (document.errors.length || document.warnings.length)
    invalidConfig("Invalid or duplicate keys in " + path);
  const value: unknown = document.toJS({ maxAliasCount: 0 });
  assertNoUnsafeKeys(value);
  const parsed = config.safeParse(value);
  if (!parsed.success)
    invalidConfig(
      "Invalid configuration at " +
        parsed.error.issues.map((issue) => issue.path.join(".") || "root").join(", "),
    );
  return {
    source,
    config: parsed.data,
    append(entry: z.infer<typeof openapi>) {
      if (!yaml)
        return (
          JSON.stringify(
            { ...parsed.data, openapi: [...(parsed.data.openapi ?? []), entry] },
            null,
            2,
          ) + "\n"
        );
      if (!document.has("openapi")) document.set("openapi", document.createNode([entry]));
      else document.addIn(["openapi"], document.createNode(entry));
      return document.toString();
    },
  };
}

export const importInput = z.strictObject({
  allowHeaderParams: z.boolean().optional(),
  spec: text,
  include: text.optional(),
  baseUrl: text.optional(),
  name: text.optional(),
});
export function importSpec(
  path: string,
  { spec, include, name, baseUrl, allowHeaderParams }: z.infer<typeof importInput>,
) {
  const selected = inspectOpenAPI(
    resolve(spec),
    include?.split(",").map((id) => id.trim()),
  );
  const overrides: Record<string, { name: string; positionalArgs: string[] }> = Object.create(null);
  const used = new Set<string>();
  for (const { id, method, path: route } of selected) {
    const parts = route.split("/").filter(Boolean);
    const group = parts.findLast((part) => !part.includes("{"));
    const item = parts.at(-1)?.startsWith("{");
    const action =
      method === "GET"
        ? item
          ? "get"
          : "list"
        : method === "POST"
          ? "create"
          : method === "DELETE"
            ? "delete"
            : "update";
    const prefix = group && !name ? toKebabCase(group) + "." : "";
    let key = prefix + action;
    if (used.has(key) || !group) key = prefix + toKebabCase(id);
    used.add(key);
    overrides[id] = { name: key, positionalArgs: [...new Set(pathParameters(route))] };
  }
  const entry = {
    spec: relative(dirname(path), resolve(spec)),
    include: selected.map((it) => it.id),
    overrides,
    ...(baseUrl ? { baseUrl } : {}),
    ...(name ? { name } : {}),
    ...(allowHeaderParams ? { allowHeaderParams } : {}),
  };
  assertNoUnsafeKeys(entry);
  return openapi.parse(entry);
}
