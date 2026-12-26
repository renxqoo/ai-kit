import type { ToolHttpResponse } from "../http/types.js";
import { resolveOutcome, type ToolOutcome } from "../tool/outcome.js";
import { isStructuredData, validateRemoteHttpBinding } from "../tool/contract.js";
import { invocationHeaders, prepareRest, restOutput } from "../tool/rest.js";
import { isPlainRecord } from "../tool/json.js";
import type { ToolDescriptor, ToolMeta, ToolOutput } from "../tool/types.js";
import { outputViolation } from "./output.js";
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
      const headers = invocationHeaders(ctx);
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
  const preview = ctx.dryRun && binding.method !== "GET";
  const request = prepareRest(
    tool.name,
    binding,
    input,
    preview && tool.policy.mode === "write" ? (tool.policy.sensitiveFields ?? []) : undefined,
    ctx.maxRequestBytes,
  );
  if (preview) {
    return { data: { preview: request }, meta: buildMeta(undefined, ctx.catalogVersion, true) };
  }
  const response = await ctx.http.request({ ...request, headers, signal: ctx.signal });
  return remoteOutput(tool, response, ctx, mapResponse);
}

function remoteOutput(
  tool: ToolDescriptor,
  response: ToolHttpResponse<unknown>,
  ctx: RemoteInvokeContext,
  mapResponse: GatewayInvokerOptions["mapResponse"],
) {
  const mapped = mapResponse?.(response, tool);
  const output =
    mapped === undefined ? decodePayload(tool, response.data, ctx.dryRun) : resolveOutcome(mapped);
  return { data: output.data, meta: buildMeta(output.meta, ctx.catalogVersion, ctx.dryRun) };
}

function decodePayload(tool: ToolDescriptor, payload: unknown, dryRun: boolean): ToolOutput {
  // Only an exact gateway envelope carries toolkit metadata. A REST response
  // or business object with other fields retains its own data and meta keys.
  if (
    !tool.http &&
    isPlainRecord(payload) &&
    Object.hasOwn(payload, "data") &&
    Object.keys(payload).every((key) => key === "data" || key === "meta")
  ) {
    const { data, meta } = payload;
    if (!isStructuredData(data) || (meta !== undefined && !isPlainRecord(meta))) {
      throw outputViolation(tool.name, tool.policy.mode === "write" && !dryRun);
    }
    return { data, meta };
  }
  return restOutput(payload);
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
