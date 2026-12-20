import { InternalError, ValidationError } from "../errors/index.js";
import type { ToolHttpResponse } from "../http/types.js";
import { resolveOutcome, type ToolOutcome } from "../tool/outcome.js";
import { hasControlChars, isStructuredData, validateRemoteHttpBinding } from "../tool/contract.js";
import { redactSensitive } from "../tool/redact.js";
import { isPlainRecord } from "../tool/validate.js";
import type { ToolDescriptor, ToolMeta, ToolOutput } from "../tool/types.js";
import type { RemoteInvokeContext, RemoteInvoker } from "./types.js";

export interface GatewayInvokerOptions {
  /** Opt in per remote tool. Return undefined to preserve the normal gateway or REST contract. */
  mapResponse?: (
    response: ToolHttpResponse<unknown>,
    tool: ToolDescriptor,
  ) => ToolOutcome | undefined;
  /** Path template for unified gateway invocation. Defaults to `/v1/tools/{name}/invoke`. */
  invokePathTemplate?: string;
}

/**
 * Default RemoteInvoker supporting BOTH:
 * 1) Unified gateway RPC: `POST /v1/tools/{name}/invoke` (server enforces permissions, dryRun, and policy).
 * 2) Declarative REST binding (`tool.http`) with strict path-param safety and local dry-run preview protection.
 */
export function createGatewayInvoker(options: GatewayInvokerOptions = {}): RemoteInvoker {
  const pathTemplate = options.invokePathTemplate ?? "/v1/tools/{name}/invoke";

  return {
    async invoke(
      tool: ToolDescriptor,
      input: Record<string, unknown>,
      ctx: RemoteInvokeContext,
    ): Promise<ToolOutput> {
      const headers: Record<string, string> = {
        "x-trace-id": ctx.traceId,
        "x-ai-kit-channel": ctx.channel,
      };
      if (ctx.catalogVersion) headers["x-catalog-version"] = ctx.catalogVersion;
      if (ctx.dryRun) headers["x-dry-run"] = "true";

      if (tool.http) {
        return invokeDeclarativeRest(tool, input, headers, ctx, options.mapResponse);
      }

      const path = pathTemplate.replace("{name}", encodeURIComponent(tool.name));
      const response = await ctx.http.post<unknown>(
        path,
        { input, dryRun: ctx.dryRun },
        { headers, signal: ctx.signal },
      );
      return remoteOutput(tool, response, ctx, options.mapResponse);
    },
  };
}

async function invokeDeclarativeRest(
  tool: ToolDescriptor,
  input: Record<string, unknown>,
  headers: Record<string, string>,
  ctx: RemoteInvokeContext,
  mapResponse: GatewayInvokerOptions["mapResponse"],
): Promise<ToolOutput> {
  // Always validate binding defensively even for custom CatalogProvider implementations.
  const binding = validateRemoteHttpBinding(tool.name, tool.http, tool.policy);
  const consumed = new Set<string>();
  const sensitive = tool.policy.mode === "write" ? tool.policy.sensitiveFields : undefined;
  const sensitiveRootKeys = new Set(
    (sensitive ?? [])
      .filter((p) => p.startsWith("/") && !p.slice(1).includes("/"))
      .map((p) => p.slice(1).replace(/~1/g, "/").replace(/~0/g, "~")),
  );

  const substitutePath = (redactSensitiveParams: boolean) =>
    binding.path.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (_match, key: string) => {
      consumed.add(key);
      const val = Object.hasOwn(input, key) ? input[key] : undefined;
      if (val === undefined || val === null) {
        throw new ValidationError({
          subtype: "missing_path_param",
          message: `Missing required path parameter "${key}" for tool "${tool.name}"`,
          details: { param: key },
        });
      }
      if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {
        throw new ValidationError({
          subtype: "invalid_path_param",
          message: `Path parameter "${key}" for tool "${tool.name}" must be a scalar value`,
          details: { param: key },
        });
      }
      const str = String(val);
      if (
        !str ||
        str === "." ||
        str === ".." ||
        str.includes("/") ||
        str.includes("\\") ||
        hasControlChars(str)
      ) {
        throw new ValidationError({
          subtype: "invalid_path_param",
          message: `Invalid path parameter "${key}" for tool "${tool.name}"`,
          details: { param: key },
        });
      }
      if (
        redactSensitiveParams &&
        (sensitiveRootKeys.has(key) || (sensitive as readonly string[] | undefined)?.includes(""))
      ) {
        return "[REDACTED]";
      }
      return encodeURIComponent(str);
    });

  const path = substitutePath(false);

  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!consumed.has(key)) rest[key] = value;
  }

  const payloadMode =
    binding.payload ?? (binding.method === "GET" || binding.method === "DELETE" ? "query" : "body");

  // Never send a non-GET REST mutation during dry-run (raw REST endpoints ignore X-Dry-Run).
  if (ctx.dryRun && binding.method !== "GET") {
    return {
      data: {
        preview: {
          method: binding.method,
          path: sensitive?.length ? substitutePath(true) : path,
          [payloadMode]: redactSensitive(rest, sensitive),
        },
      },
      meta: buildMeta(undefined, ctx.catalogVersion, true),
    };
  }

  const response = await ctx.http.request<unknown>({
    method: binding.method,
    path,
    headers,
    signal: ctx.signal,
    ...(payloadMode === "query"
      ? { query: Object.keys(rest).length > 0 ? rest : undefined }
      : { body: rest }),
  });

  return remoteOutput(tool, response, ctx, mapResponse);
}

function remoteOutput(
  tool: ToolDescriptor,
  response: ToolHttpResponse<unknown>,
  ctx: RemoteInvokeContext,
  mapResponse: GatewayInvokerOptions["mapResponse"],
) {
  const mapped = mapResponse?.(response, tool);
  if (mapped !== undefined) {
    const output = resolveOutcome(mapped);
    return { data: output.data, meta: buildMeta(output.meta, ctx.catalogVersion, ctx.dryRun) };
  }
  // REST tool responses are raw business data. Only the gateway protocol unwraps envelopes.
  return normalizeRemoteOutput(
    tool.name,
    response.data,
    ctx.catalogVersion,
    ctx.dryRun,
    !tool.http,
  );
}

function normalizeRemoteOutput(
  toolName: string,
  payload: unknown,
  catalogVersion: string | undefined,
  dryRun: boolean,
  unwrapEnvelope: boolean,
): ToolOutput {
  if (payload === undefined) {
    return {
      data: null,
      meta: buildMeta(undefined, catalogVersion, dryRun),
    };
  }
  if (unwrapEnvelope && isPlainRecord(payload) && Object.hasOwn(payload, "data")) {
    const rawMeta = payload.meta;
    const validMeta = rawMeta === undefined || isPlainRecord(rawMeta);
    const onlyEnvelopeKeys = Object.keys(payload).every((k) => k === "data" || k === "meta");
    if (onlyEnvelopeKeys && validMeta) {
      if (!isStructuredData(payload.data)) {
        throw new InternalError({
          subtype: "contract_violation",
          message: `Remote tool "${toolName}" returned non-structured data`,
        });
      }
      return {
        data: payload.data,
        meta: buildMeta(rawMeta as ToolMeta | undefined, catalogVersion, dryRun),
      };
    }
  }
  if (!isStructuredData(payload)) {
    return {
      data: { value: payload },
      meta: buildMeta(undefined, catalogVersion, dryRun),
    };
  }
  return {
    data: payload,
    meta: buildMeta(undefined, catalogVersion, dryRun),
  };
}

function buildMeta(
  existing: ToolMeta | undefined,
  catalogVersion: string | undefined,
  dryRun: boolean,
): ToolMeta | undefined {
  const meta: ToolMeta = isPlainRecord(existing) ? { ...existing } : {};
  if (catalogVersion && meta.catalogVersion === undefined) meta.catalogVersion = catalogVersion;
  if (dryRun) meta.dryRun = true;
  return Object.keys(meta).length > 0 ? meta : undefined;
}
