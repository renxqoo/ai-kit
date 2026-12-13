import { createCatalogCache } from "./cache.js";
import { selectFromCatalog } from "./lookup.js";
import { ApiError, InternalError, NetworkError } from "../errors/index.js";
import { classifyHttpError, createHttpClient, type FetchLike } from "../http/client.js";
import { createSingleflight, makeCancelledError } from "../store/concurrency.js";
import type { KeyValueStore } from "../store/types.js";
import {
  assertSafeIdempotencyHeader,
  assertValidToolName,
  deriveToolGroup,
  validateRemoteHttpBinding,
} from "../tool/contract.js";
import { filterToolsByQuery } from "../tool/search.js";
import { isPlainRecord } from "../tool/validate.js";
import type { AuthIdentity, ToolDescriptor, ToolPolicy } from "../tool/types.js";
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
          const res = await http.get<unknown>(toolsPath, {
            headers,
            signal: sharedSignal,
            allowHttpErrors: true,
          });
          if (res.status >= 400) throw classifyHttpError(res);

          let snapshot: CatalogSnapshot;
          if (res.status === 304 && cached?.etag) {
            snapshot = {
              ...cached,
              etag: res.headers.etag ?? cached.etag,
              fetchedAt: Date.now(),
              fromCache: false,
            };
          } else if (res.status >= 200 && res.status < 300) {
            const parsed = (options.parseResponse ?? defaultParseCatalogResponse)(res.data);
            const names = new Set<string>();
            for (const tool of parsed.tools) {
              if (names.has(tool.name)) {
                throw new InternalError({
                  subtype: "invalid_catalog_response",
                  message: `Duplicate catalog tool name "${tool.name}"`,
                });
              }
              names.add(tool.name);
            }
            snapshot = {
              version: parsed.version,
              ...(res.headers.etag ? { etag: res.headers.etag } : {}),
              fetchedAt: Date.now(),
              tools: parsed.tools,
              fromCache: false,
            };
          } else {
            throw new InternalError({
              subtype: "unexpected_catalog_status",
              code: res.status,
              message: `Gateway catalog endpoint returned unexpected HTTP ${res.status}`,
            });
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

function defaultParseCatalogResponse(payload: unknown): {
  version: string;
  tools: ToolDescriptor[];
} {
  if (!isPlainRecord(payload)) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: "Catalog response must be a JSON object",
    });
  }
  const rawTools = Array.isArray(payload.tools) ? payload.tools : null;
  if (!rawTools) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: "Catalog response is missing `tools` array",
    });
  }

  const version =
    typeof payload.version === "string" && payload.version
      ? payload.version
      : typeof payload.catalogVersion === "string" && payload.catalogVersion
        ? payload.catalogVersion
        : "1";

  const tools: ToolDescriptor[] = rawTools.map((raw, idx) => normalizeRemoteTool(raw, idx));
  return { version, tools };
}

function normalizeRemoteTool(raw: unknown, index: number): ToolDescriptor {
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
  assertValidToolName(raw.name);

  const description = typeof raw.description === "string" ? raw.description : "";
  const inputSchema = isPlainRecord(raw.inputSchema)
    ? raw.inputSchema
    : { type: "object", properties: {} };

  const policy = normalizePolicy(raw.policy);
  const group = deriveToolGroup(
    raw.name,
    typeof raw.group === "string" && raw.group ? raw.group : undefined,
  );
  const http = raw.http !== undefined ? validateRemoteHttpBinding(raw.name, raw.http) : undefined;

  return {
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

function normalizePolicy(raw: unknown): ToolPolicy {
  if (!isPlainRecord(raw)) return { mode: "read" };
  if (raw.mode !== "write") return { mode: "read" };

  let idempotencyHeader: string | undefined;
  if (typeof raw.idempotencyHeader === "string" && raw.idempotencyHeader) {
    assertSafeIdempotencyHeader(raw.idempotencyHeader);
    idempotencyHeader = raw.idempotencyHeader;
  }

  return {
    mode: "write",
    ...(raw.confirmation === "required" || raw.confirmation === "none"
      ? { confirmation: raw.confirmation }
      : {}),
    ...(raw.idempotency === "required" || raw.idempotency === "optional"
      ? { idempotency: raw.idempotency }
      : {}),
    ...(idempotencyHeader ? { idempotencyHeader } : {}),
    ...(typeof raw.dryRun === "boolean" ? { dryRun: raw.dryRun } : {}),
    ...(Array.isArray(raw.sensitiveFields)
      ? {
          sensitiveFields: raw.sensitiveFields.filter(
            (f): f is `/${string}` => typeof f === "string" && f.startsWith("/"),
          ),
        }
      : {}),
  };
}
