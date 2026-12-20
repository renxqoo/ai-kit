import { createCatalogCache } from "./cache.js";
import { selectFromCatalog } from "./lookup.js";
import { ApiError, InternalError, NetworkError } from "../errors/index.js";
import { classifyHttpError, createHttpClient, type FetchLike } from "../http/client.js";
import { createSingleflight, makeCancelledError } from "../store/concurrency.js";
import type { KeyValueStore } from "../store/types.js";
import {
  assertToolPolicy,
  assertValidToolName,
  deriveToolGroup,
  validateRemoteHttpBinding,
} from "../tool/contract.js";
import { filterToolsByQuery } from "../tool/search.js";
import { isPlainRecord } from "../tool/validate.js";
import type { AuthIdentity, ToolDescriptor } from "../tool/types.js";
import type { CatalogProvider, CatalogQueryOptions, CatalogSnapshot } from "./types.js";

export interface HttpCatalogOptions {
  baseUrl: string;
  /** Gateway catalog endpoint. Defaults to `/v1/tools`. */
  toolsPath?: string;
  /** Cache store (FileStore for local CLI/MCP; LruCacheStore/Redis adapter for Remote MCP). */
  cache?: KeyValueStore;
  /** Cache freshness window in ms. Defaults to 60_000 (1 minute). */
  ttlMs?: number;
  /** Allow stale data on retryable failures of ordinary reads. Explicit refresh always reports errors. Default true. */
  staleOnError?: boolean;
  /** Upper bound on tracked subject/key metadata entries to prevent unbounded memory growth. Default 2048. */
  maxTrackedKeys?: number;
  timeoutMs?: number;
  fetch?: FetchLike;
  /** Optional custom response adapter if a gateway returns a non-default payload shape. */
  parseResponse?: (payload: unknown) => { version: string; tools: ToolDescriptor[] };
}

/** Account-scoped dynamic catalog with conditional GETs and cancellable shared fetches. */
export function createHttpCatalog(options: HttpCatalogOptions): CatalogProvider {
  const normalizedBase = options.baseUrl.replace(/\/+$/, "");
  const toolsPath = options.toolsPath ?? "/v1/tools";
  const ttlMs =
    typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs)
      ? Math.max(0, options.ttlMs)
      : 60_000;
  const staleOnError = options.staleOnError ?? true;
  const maxTrackedKeys =
    typeof options.maxTrackedKeys === "number" && Number.isFinite(options.maxTrackedKeys)
      ? Math.max(16, Math.floor(options.maxTrackedKeys))
      : 2048;
  const http = createHttpClient({
    baseUrl: normalizedBase,
    timeoutMs: options.timeoutMs ?? 15_000,
    fetch: options.fetch,
  });

  const singleflight = createSingleflight<CatalogSnapshot>("Catalog request cancelled");
  const cache = createCatalogCache(normalizedBase, toolsPath, options.cache, maxTrackedKeys);

  async function list(
    auth: AuthIdentity | null,
    opts?: CatalogQueryOptions,
  ): Promise<CatalogSnapshot> {
    const signal = opts?.signal;
    if (signal?.aborted) throw makeCancelledError("Catalog request cancelled", signal.reason);
    const entry = await cache.read(auth);
    if (signal?.aborted) throw makeCancelledError("Catalog request cancelled", signal.reason);
    const cached = entry.snapshot;
    if (cached && !opts?.refresh && Date.now() - cached.fetchedAt < ttlMs) {
      return { ...cached, fromCache: true };
    }

    // Only the HTTP work is shared. Each waiter owns its cancellation and freshness policy.
    try {
      return await singleflight.run(
        entry.key,
        async (sharedSignal) => {
          const headers: Record<string, string> = { accept: "application/json" };
          if (auth?.token) headers.authorization = `Bearer ${auth.token}`;
          if (cached?.etag) headers["if-none-match"] = cached.etag;
          let snapshot: CatalogSnapshot;
          try {
            const res = await http.get<unknown>(toolsPath, {
              headers,
              signal: sharedSignal,
              allowHttpErrors: true,
            });
            if (res.status >= 400) throw classifyHttpError(res);

            if (res.status === 304 && cached?.etag) {
              snapshot = {
                ...cached,
                etag: res.headers.etag ?? cached.etag,
                fetchedAt: Date.now(),
                fromCache: false,
              };
            } else if (res.status >= 200 && res.status < 300) {
              snapshot = {
                ...parseCatalogResponse(res.data, options.parseResponse),
                ...(res.headers.etag ? { etag: res.headers.etag } : {}),
                fetchedAt: Date.now(),
                fromCache: false,
              };
            } else {
              throw new InternalError({
                subtype: "unexpected_catalog_status",
                code: res.status,
                message: `Gateway catalog endpoint returned unexpected HTTP ${res.status}`,
              });
            }
          } catch (error) {
            // Includes malformed JSON rejected before the response reaches the catalog parser.
            if (cached && error instanceof InternalError && (await entry.current())) {
              await cache.invalidate(auth);
            }
            throw error;
          }
          await entry.save(snapshot);
          return snapshot;
        },
        signal,
      );
    } catch (error) {
      const transient =
        (error instanceof NetworkError || error instanceof ApiError) && error.retryable === true;
      if (!opts?.refresh && staleOnError && cached && transient) {
        const current = await entry.current();
        if (signal?.aborted) throw makeCancelledError("Catalog request cancelled", signal.reason);
        if (current) return { ...cached, fromCache: true, offlineError: error };
      }
      throw error;
    }
  }

  return {
    gateway: { baseUrl: normalizedBase, fetch: options.fetch },
    list,
    invalidate: cache.invalidate,
    async get(name, auth, opts) {
      const { match } = await selectFromCatalog(
        (refresh) => list(auth, { ...opts, refresh }),
        (tools) => tools.find((t) => t.name === name),
        { refresh: opts?.refresh },
      );
      return match;
    },
    async search(query, auth, opts) {
      const snapshot = await list(auth, opts);
      return filterToolsByQuery(snapshot.tools, query);
    },
  };
}

function parseCatalogResponse(data: unknown, parse?: HttpCatalogOptions["parseResponse"]) {
  let payload = data;
  if (parse) {
    try {
      payload = parse(data);
    } catch (cause) {
      throw new InternalError({
        subtype: "invalid_catalog_response",
        message: "The configured catalog parser rejected the gateway response",
        cause,
      });
    }
  }
  if (!isPlainRecord(payload) || !Array.isArray(payload.tools)) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: "Expected a catalog object with a tools array",
    });
  }
  const version = parse ? payload.version : (payload.version ?? payload.catalogVersion ?? "1");
  if (typeof version !== "string" || !version) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: "Expected a nonempty catalog version",
    });
  }
  const names = new Set<string>();
  const tools = payload.tools.map((raw, index) => {
    const tool = normalizeRemoteTool(raw, index, !!parse);
    if (names.has(tool.name)) {
      throw new InternalError({
        subtype: "invalid_catalog_response",
        message: `Duplicate catalog tool name "${tool.name}"`,
      });
    }
    names.add(tool.name);
    return tool;
  });
  return { version, tools };
}

function normalizeRemoteTool(raw: unknown, index: number, custom: boolean): ToolDescriptor {
  if (!isPlainRecord(raw)) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Catalog tool at index ${index} must be an object`,
    });
  }
  if (typeof raw.name !== "string" || !raw.name) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Catalog tool at index ${index} is missing a valid name`,
    });
  }
  // Custom parsers can map provider-specific names, but must honor the same execution policy.
  if (!custom) assertValidToolName(raw.name);
  if ((custom || raw.source !== undefined) && raw.source !== "remote") {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Expected a remote binding for "${raw.name}"`,
    });
  }

  const description = typeof raw.description === "string" ? raw.description : "";
  const inputSchema =
    raw.inputSchema === undefined && !custom ? { type: "object", properties: {} } : raw.inputSchema;
  if (
    !isPlainRecord(inputSchema) ||
    (inputSchema.type !== undefined && inputSchema.type !== "object")
  ) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Expected an object input schema for "${raw.name}"`,
    });
  }
  const policy = raw.policy;
  assertToolPolicy(policy, raw.name, "invalid_catalog_response");
  const group = deriveToolGroup(
    raw.name,
    typeof raw.group === "string" && raw.group ? raw.group : undefined,
  );
  const http =
    raw.http !== undefined ? validateRemoteHttpBinding(raw.name, raw.http, policy) : undefined;

  return {
    ...(custom ? raw : {}),
    name: raw.name,
    ...(group ? { group } : {}),
    description,
    inputSchema,
    policy,
    source: "remote",
    ...(typeof raw.openWorld === "boolean" ? { openWorld: raw.openWorld } : {}),
    ...(Array.isArray(raw.examples) ? { examples: raw.examples.filter(isPlainRecord) } : {}),
    ...(typeof raw.usageHint === "string" ? { usageHint: raw.usageHint } : {}),
    ...(http ? { http } : {}),
  };
}
