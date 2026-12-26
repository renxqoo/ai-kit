import type * as z from "zod";
import { ApiError, AuthenticationError, InternalError } from "../errors/index.js";
import { joinUrl, mergeHeaders, validateTimeoutMs } from "../http/request.js";
import type { ToolHttpResponse } from "../http/types.js";
import {
  assertSafeHeaderValue,
  isInputHeader,
  assertValidToolName,
  checkReadRetries,
  validateRemoteHttpBinding,
} from "./contract.js";
import { compileToolInput } from "./define.js";
import { isPlainRecord } from "./json.js";
import { localDescriptor, type LocalToolFields } from "./local.js";
import { resolveOutcome, type ToolOutcome } from "./outcome.js";
import {
  invocationHeaders,
  pathParameters,
  prepareRest,
  restOutput,
  type RestBinding,
} from "./rest.js";
import { encodeBody, filePointers } from "./rest-body.js";
import { schemasAtValue } from "./schema.js";
import type {
  JsonSchema,
  RegisteredLocalTool,
  ToolDescriptor,
  ToolExecutionContext,
  ToolPolicy,
  WritePolicy,
} from "./types.js";

type PerRequest<T> = T | ((ctx: ToolExecutionContext) => T | Promise<T>);
export interface HttpCredentials {
  headers?: Record<string, string>;
  query?: Record<string, string>;
}
export type HttpServiceAuth =
  | { type: "basic"; username: PerRequest<string>; password: PerRequest<string> }
  | { type: "cookie"; name: string; value: PerRequest<string> }
  | {
      type: "custom";
      resolve: (ctx: ToolExecutionContext) => HttpCredentials | Promise<HttpCredentials>;
    }
  | { type: "apiKey"; header: string; value: PerRequest<string> }
  | { type: "query"; param: string; value: PerRequest<string> }
  | { type: "bearer"; token: PerRequest<string> }
  | { type: "oauth" };

interface PageFields {
  cursor: string;
  items: string;
  nextToken: string;
}

export interface HttpServiceSettings {
  headers?: PerRequest<Record<string, string>>;
  /** Field names for cursor-based lists. The public query field is always nextToken. */
  pagination?: false | PageFields;
  /** Deadline for the whole operation, including backoff and credential refresh. */
  timeoutMs?: number;
  /** Extra attempts for transient GET failures only. Defaults to zero. */
  retries?: number;
  responseType?: "json" | "text" | "bytes";
  /** Attach the response status and headers to default results. */
  includeResponseHeaders?: boolean;
  /** Translate a provider response, including business errors and cursor metadata. */
  mapResponse?: (response: ToolHttpResponse, tool: ToolDescriptor) => ToolOutcome | undefined;
}

export interface HttpServiceOperation
  extends RestBinding, HttpServiceSettings, Omit<LocalToolFields, "name"> {
  input?: z.ZodObject;
  inputSchema?: JsonSchema;
  positionalArgs?: readonly string[];
  policy?: ToolPolicy;
}

export interface HttpServiceOptions extends HttpServiceSettings {
  name?: string;
  baseUrl: string;
  auth?: HttpServiceAuth;
  /** Additional redaction paths for every write operation, including custom policies. */
  sensitiveFields?: WritePolicy["sensitiveFields"];
  operations: Readonly<Record<string, HttpServiceOperation>>;
}

function invalid(message: string): never {
  throw new InternalError({ subtype: "invalid_http_service", message });
}

export function serviceUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    invalid("Supply an absolute HTTP service URL");
  }
  if (
    typeof value !== "string" ||
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    value.includes("?") ||
    value.includes("#")
  ) {
    invalid("Supply an absolute HTTP service URL without credentials, query or fragment");
  }
  return url.href;
}

function checkSettings(settings: HttpServiceSettings) {
  if (settings.timeoutMs !== undefined) validateTimeoutMs(settings.timeoutMs);
  checkReadRetries(settings.retries);
  const page = settings.pagination;
  if (
    page !== undefined &&
    page !== false &&
    (!page ||
      [page.cursor, page.items, page.nextToken].some(
        (key) => typeof key !== "string" || !key.trim(),
      ) ||
      page.items === page.nextToken)
  )
    invalid("Invalid pagination field names");
}

function pageOutcome(data: unknown, fields: PageFields): ToolOutcome {
  const items =
    isPlainRecord(data) && Object.hasOwn(data, fields.items) ? data[fields.items] : undefined;
  const nextToken =
    isPlainRecord(data) && Object.hasOwn(data, fields.nextToken)
      ? data[fields.nextToken]
      : undefined;
  if (
    !Array.isArray(items) ||
    (nextToken != null && (typeof nextToken !== "string" || !nextToken))
  ) {
    throw new ApiError({
      subtype: "invalid_pagination",
      message: "Expected an array and an optional nonempty cursor string",
    });
  }
  const pagination = nextToken == null ? { complete: true } : { complete: false, nextToken };
  return { state: "succeeded", data: items, meta: { pagination } };
}

function checkBinding(tool: ToolDescriptor, binding: RestBinding) {
  const params = pathParameters(binding.path);
  if (binding.query !== undefined && !Array.isArray(binding.query))
    invalid("query must be a list of field names");
  if (
    binding.bodyField !== undefined &&
    (!binding.bodyField || binding.method === "GET" || binding.payload === "query")
  ) {
    invalid(`Invalid bodyField for ${tool.name}`);
  }
  const fields = new Set<string>();
  for (const schema of schemasAtValue(tool.inputSchema)) {
    if (isPlainRecord(schema.properties))
      for (const key of Object.keys(schema.properties)) fields.add(key);
  }
  const headerNames = new Set<string>();
  for (const name of Object.values(binding.headerFields ?? {})) {
    if (typeof name !== "string" || !isInputHeader(name) || headerNames.has(name.toLowerCase()))
      invalid("Invalid or duplicate header binding for " + tool.name);
    headerNames.add(name.toLowerCase());
  }
  const assigned = new Set<string>();
  for (const key of [
    ...new Set(params),
    ...(binding.query ?? []),
    ...Object.keys(binding.headerFields ?? {}),
    ...(binding.bodyField ? [binding.bodyField] : []),
  ]) {
    if (!fields.has(key) || assigned.has(key))
      invalid(`Unknown or conflicting field "${key}" for ${tool.name}`);
    assigned.add(key);
  }
  return fields;
}

async function resolve<T>(option: PerRequest<T>, ctx: ToolExecutionContext): Promise<T> {
  return typeof option === "function"
    ? (option as (ctx: ToolExecutionContext) => T | Promise<T>)(ctx)
    : option;
}

export function basicCredential(username: string, password: string) {
  if (!username || username.includes(":") || !password)
    throw new AuthenticationError({
      subtype: "missing_credentials",
      message: "Basic authentication requires a username without ':' and a password",
    });
  return Buffer.from(username + ":" + password, "utf8").toString("base64");
}

export function cookieHeader(name: string, value: string) {
  if (!/^[A-Za-z0-9_.-]+$/.test(name) || !value || /[;,\s]/.test(value))
    invalid("Invalid cookie name or value");
  assertSafeHeaderValue(value, "cookie");
  return name + "=" + value;
}

type CredentialScheme =
  | { type: "oauth" | "bearer" | "basic" }
  | { type: "query"; param: string }
  | { type: "apiKey"; header: string }
  | { type: "cookie"; name: string };

export function httpCredential(auth: CredentialScheme, token: string | undefined): HttpCredentials {
  if (typeof token !== "string" || !token.trim())
    throw new AuthenticationError({
      subtype: "missing_credentials",
      message: "HTTP service credentials are missing",
    });
  if (auth.type === "cookie") return { headers: { cookie: cookieHeader(auth.name, token) } };
  if (auth.type === "query") return { query: { [auth.param]: token } };
  assertSafeHeaderValue(token, "service credential");
  if (auth.type === "apiKey") return { headers: { [auth.header]: token } };
  return { headers: { authorization: (auth.type === "basic" ? "Basic " : "Bearer ") + token } };
}

export async function resolveHttpAuth(
  auth: HttpServiceAuth | undefined,
  ctx: ToolExecutionContext,
): Promise<HttpCredentials> {
  if (!auth) return {};
  if (auth.type === "custom") return auth.resolve(ctx);
  if (auth.type === "basic")
    return httpCredential(
      auth,
      basicCredential(await resolve(auth.username, ctx), await resolve(auth.password, ctx)),
    );
  const token =
    auth.type === "oauth"
      ? ctx.auth?.token
      : await resolve(auth.type === "bearer" ? auth.token : auth.value, ctx);
  return httpCredential(auth, token);
}

function register(
  service: HttpServiceOptions,
  key: string,
  operation: HttpServiceOperation,
): RegisteredLocalTool {
  assertValidToolName(key);
  checkSettings(operation);
  const name = service.name ? service.name + "." + key : key;
  if (operation.input !== undefined && operation.inputSchema !== undefined) {
    invalid(`Choose one of input and inputSchema for ${name}`);
  }
  let policy: ToolPolicy =
    operation.policy === undefined
      ? operation.method === "GET"
        ? { mode: "read" }
        : { mode: "write", confirmation: "required", dryRun: true }
      : operation.policy;
  const files = filePointers(operation.encoding?.body, operation.bodyField);
  const masks = service.sensitiveFields ?? [];
  if (!Array.isArray(masks)) invalid("Invalid service sensitiveFields");
  if ((files.length || masks.length) && policy?.mode === "write") {
    if (!Array.isArray(policy.sensitiveFields ?? [])) invalid("Invalid sensitiveFields");
    policy = {
      ...policy,
      sensitiveFields: [...new Set([...masks, ...(policy.sensitiveFields ?? []), ...files])],
    };
  }
  const descriptor = localDescriptor(
    { ...operation, name },
    {
      policy,
      openWorld: operation.openWorld ?? true,
      inputSchema:
        operation.inputSchema === undefined
          ? compileToolInput(name, operation.input)
          : operation.inputSchema,
    },
  );
  const binding = {
    ...validateRemoteHttpBinding(name, operation, descriptor.policy),
    query: operation.query,
    headerFields: operation.headerFields,
    bodyField: operation.bodyField,
    encoding: operation.encoding,
  };
  const fields = checkBinding(descriptor, binding);
  const page = operation.pagination ?? service.pagination;
  const paging = page && binding.method === "GET" && fields.has("nextToken") ? page : undefined;
  if (operation.pagination && !paging)
    invalid(`Pagination requires a GET with a nextToken field for ${name}`);
  if (
    paging &&
    (pathParameters(binding.path).includes("nextToken") ||
      (paging.cursor !== "nextToken" && fields.has(paging.cursor)))
  )
    invalid(`Conflicting pagination field for ${name}`);
  const timeoutMs = operation.timeoutMs ?? service.timeoutMs;
  const retries = binding.method === "GET" ? (operation.retries ?? service.retries ?? 0) : 0;
  const responseType = operation.responseType ?? service.responseType;
  const includeResponseHeaders = operation.includeResponseHeaders ?? service.includeResponseHeaders;
  const mapResponse = operation.mapResponse ?? service.mapResponse;
  const sensitive =
    descriptor.policy.mode === "write" ? descriptor.policy.sensitiveFields : undefined;

  return {
    descriptor,
    schema: operation.input,
    readRetries: retries,
    executionLimit: timeoutMs === undefined ? undefined : () => ({ timeoutMs }),
    dryRunPreview: (ctx, input) => ({
      data: { preview: prepareRest(name, binding, input, sensitive ?? [], ctx.maxRequestBytes) },
      meta: { dryRun: true },
    }),
    async run(ctx, input) {
      const request = prepareRest(name, binding, input);
      if (
        paging &&
        request.query &&
        paging.cursor !== "nextToken" &&
        Object.hasOwn(request.query, "nextToken")
      ) {
        request.query[paging.cursor] = request.query.nextToken;
        delete request.query.nextToken;
      }
      const credentials = await resolveHttpAuth(service.auth, ctx);
      if (credentials.query) request.query = { ...request.query, ...credentials.query };
      const headers = mergeHeaders(
        await resolve(service.headers, ctx),
        await resolve(operation.headers, ctx),
        request.headers,
        credentials.headers,
        invocationHeaders(ctx),
      );
      const policy = descriptor.policy;
      if (
        policy.mode === "write" &&
        Object.hasOwn(headers, (policy.idempotencyHeader ?? "idempotency-key").toLowerCase())
      ) {
        invalid("Supply the idempotency key through the invocation instead of HTTP headers");
      }
      const response = await ctx.http.request({
        ...request,
        body: encodeBody(request.body, binding.encoding?.body, headers),
        path: joinUrl(service.baseUrl, request.path),
        queryEncoding: binding.encoding?.query,
        responseType,
        headers,
        signal: ctx.signal,
        timeoutMs,
      });
      const outcome = mapResponse?.(response, descriptor);
      if (outcome !== undefined) return resolveOutcome(outcome);
      const output = paging
        ? resolveOutcome(pageOutcome(response.data, paging))
        : restOutput(
            response.data instanceof Uint8Array
              ? {
                  contentType: response.headers["content-type"] ?? "application/octet-stream",
                  bytes: response.data.byteLength,
                  base64: Buffer.from(response.data).toString("base64"),
                }
              : response.data,
          );
      if (!includeResponseHeaders) return output;
      return {
        ...output,
        meta: { ...output.meta, status: response.status, headers: response.headers },
      };
    },
  };
}

/** Register a fixed list of operations. URLs, credentials and mappings stay private. */
export function defineHttpService(options: HttpServiceOptions): RegisteredLocalTool[] {
  if (options.name !== undefined) assertValidToolName(options.name);
  const baseUrl = serviceUrl(options.baseUrl);
  checkSettings(options);
  const { auth, operations } = options;
  if (
    auth !== undefined &&
    (!auth ||
      !["apiKey", "query", "bearer", "oauth", "cookie", "basic", "custom"].includes(auth.type))
  )
    invalid("Unknown service authentication type");
  if (
    auth?.type === "apiKey" &&
    (typeof auth.header !== "string" || !/^[a-zA-Z0-9-]+$/.test(auth.header))
  )
    invalid("Invalid API key header");
  if (
    auth?.type === "query" &&
    (typeof auth.param !== "string" || !/^[a-zA-Z0-9_.-]+$/.test(auth.param))
  )
    invalid("Invalid API key query parameter");
  if (!isPlainRecord(operations) || !Object.keys(operations).length)
    invalid("Select at least one HTTP operation");
  if (auth?.type === "custom" && typeof auth.resolve !== "function")
    invalid("Custom authentication requires a resolver");
  const service = { ...options, baseUrl };
  return Object.entries(operations).map(([key, operation]) => register(service, key, operation));
}
