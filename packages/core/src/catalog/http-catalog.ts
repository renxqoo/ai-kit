import { createHash } from "node:crypto";
import {
  AuthenticationError,
  AuthorizationError,
  InternalError,
  NetworkError,
} from "../errors/index.js";
import { classifyHttpError, createHttpClient, type FetchLike } from "../http/client.js";
import type { HttpMethod } from "../http/types.js";
import { createLruCacheStore } from "../store/lru-cache.js";
import type { KeyValueStore } from "../store/types.js";
import {
  assertSafeIdempotencyHeader,
  assertValidToolName,
  deriveToolGroup,
} from "../tool/define.js";
import { filterToolsByQuery } from "../tool/search.js";
import { isPlainRecord } from "../tool/validate.js";
import type { AuthIdentity, RemoteHttpBinding, ToolDescriptor, ToolPolicy } from "../tool/types.js";
import type { CatalogProvider, CatalogQueryOptions, CatalogSnapshot } from "./types.js";

const ALLOWED_HTTP_METHODS = new Set<HttpMethod>(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export interface HttpCatalogOptions {
  baseUrl: string;
  /** Gateway catalog endpoint. Defaults to `/v1/tools`. */
  toolsPath?: string;
  /** Cache store (FileStore for local CLI/MCP; LruCacheStore/Redis adapter for Remote MCP). */
  cache?: KeyValueStore;
  /** Cache freshness window in ms. Defaults to 60_000 (1 minute). */
  ttlMs?: number;
  /** Serve stale cache if gateway catalog endpoint transiently fails (non-auth errors). Default true. */
  staleOnError?: boolean;
  /** Upper bound on tracked subject/key metadata entries to prevent unbounded memory growth. Default 2048. */
  maxTrackedKeys?: number;
  timeoutMs?: number;
  fetch?: FetchLike;
  /** Optional custom response adapter if a gateway returns a non-default payload shape. */
  parseResponse?: (payload: unknown) => { version: string; tools: ToolDescriptor[] };
}

interface SharedCatalogFetch {
  readonly promise: Promise<CatalogSnapshot>;
  readonly controller: AbortController;
  waiters: number;
}

/**
 * Dynamic account-scoped tool catalog with:
 * - Unambiguous per-gateway + per-subject + sorted-scopes cache keys
 * - Monotonic generation fencing so `invalidate()` can never be overwritten by stale in-flight fetches
 * - Token-isolated, refcounted abort-safe singleflight deduplication
 * - Strict validation of remote `tool.http` and `policy.idempotencyHeader`
 */
export function createHttpCatalog(options: HttpCatalogOptions): CatalogProvider {
  const normalizedBase = options.baseUrl.replace(/\/+$/, "");
  const toolsPath = options.toolsPath ?? "/v1/tools";
  const cache = options.cache ?? createLruCacheStore(256);
  const ttlMs = options.ttlMs ?? 60_000;
  const staleOnError = options.staleOnError ?? true;
  const maxTrackedKeys = Math.max(16, Math.floor(options.maxTrackedKeys ?? 2048));
  const http = createHttpClient({
    baseUrl: normalizedBase,
    timeoutMs: options.timeoutMs ?? 15_000,
    fetch: options.fetch,
  });

  const inflight = new Map<string, SharedCatalogFetch>();
  const keyGenerations = new Map<string, number>();
  const subjectKeys = new Map<string, Set<string>>();
  let trackedKeyCount = 0;
  let globalGeneration = 0;

  function currentGen(key: string): number {
    return globalGeneration + (keyGenerations.get(key) ?? 0);
  }

  function maxGenerationOffset(): number {
    let max = 0;
    for (const v of keyGenerations.values()) {
      if (v > max) max = v;
    }
    return max;
  }

  function bumpKeyGeneration(key: string): void {
    if (keyGenerations.size >= maxTrackedKeys && !keyGenerations.has(key)) {
      // Compact while preserving strict monotonicity of currentGen(k) for every key k.
      globalGeneration += maxGenerationOffset() + 1;
      keyGenerations.clear();
      return;
    }
    keyGenerations.set(key, (keyGenerations.get(key) ?? 0) + 1);
  }

  function computeCacheKey(auth: AuthIdentity | null): { subject: string; key: string } {
    const subject = auth?.subject ?? "anonymous";
    const sortedScopes = auth?.scopes?.length ? [...new Set(auth.scopes)].sort() : [];
    const digest = createHash("sha256")
      .update(JSON.stringify([normalizedBase, toolsPath, subject, sortedScopes]))
      .digest("hex")
      .slice(0, 24);
    return { subject, key: `catalog:${digest}` };
  }

  function trackSubjectKey(subject: string, key: string): void {
    let set = subjectKeys.get(subject);
    if (set) {
      // Refresh subject recency (LRU)
      subjectKeys.delete(subject);
      subjectKeys.set(subject, set);
      if (set.has(key)) return;
    } else {
      set = new Set();
      subjectKeys.set(subject, set);
    }
    set.add(key);
    trackedKeyCount++;
    while (trackedKeyCount > maxTrackedKeys && subjectKeys.size > 1) {
      const oldest = subjectKeys.entries().next().value;
      if (!oldest) break;
      const [oldestSubject, oldestSet] = oldest;
      subjectKeys.delete(oldestSubject);
      trackedKeyCount -= oldestSet.size;
    }
    if (trackedKeyCount > maxTrackedKeys && set.size > maxTrackedKeys) {
      for (const oldKey of set) {
        if (trackedKeyCount <= maxTrackedKeys) break;
        if (oldKey === key) continue;
        set.delete(oldKey);
        trackedKeyCount--;
      }
    }
  }

  function cacheKeyFor(auth: AuthIdentity | null): { subject: string; key: string } {
    const computed = computeCacheKey(auth);
    trackSubjectKey(computed.subject, computed.key);
    return computed;
  }

  async function fetchFresh(
    auth: AuthIdentity | null,
    cached: CatalogSnapshot | null,
    signal?: AbortSignal,
  ): Promise<CatalogSnapshot> {
    if (signal?.aborted) {
      throw new NetworkError({
        subtype: "cancelled",
        message: "Catalog request cancelled",
        retryable: false,
        cause: signal.reason,
      });
    }

    const { key } = cacheKeyFor(auth);
    const startGen = currentGen(key);
    const tokenHash = auth?.token
      ? createHash("sha256").update(auth.token).digest("hex").slice(0, 16)
      : "anon";
    const inflightKey = `${key}:${tokenHash}:${startGen}`;

    let shared = inflight.get(inflightKey);
    if (shared?.controller.signal.aborted) {
      inflight.delete(inflightKey);
      shared = undefined;
    }
    if (!shared) {
      const controller = new AbortController();
      const promise = (async (): Promise<CatalogSnapshot> => {
        const headers: Record<string, string> = { accept: "application/json" };
        if (auth?.token) headers.authorization = `Bearer ${auth.token}`;
        // Only send If-None-Match when we have a genuine server-supplied ETag.
        if (cached?.etag) headers["if-none-match"] = cached.etag;

        try {
          const res = await http.get<unknown>(toolsPath, {
            headers,
            signal: controller.signal,
            allowHttpErrors: true,
          });

          if (res.status === 304 && cached) {
            const refreshed: CatalogSnapshot = { ...cached, fetchedAt: Date.now() };
            if (currentGen(key) === startGen) {
              await cache.set(key, refreshed);
            }
            return refreshed;
          }

          if (res.status >= 400) {
            throw classifyHttpError(res);
          }

          if (res.status < 200 || res.status >= 300) {
            throw new InternalError({
              subtype: "unexpected_catalog_status",
              code: res.status,
              message: `Gateway catalog endpoint returned unexpected HTTP ${res.status}`,
            });
          }

          const parsed = options.parseResponse
            ? options.parseResponse(res.data)
            : defaultParseCatalogResponse(res.data);
          const etag = res.headers.etag;
          const snapshot: CatalogSnapshot = {
            version: parsed.version,
            ...(etag ? { etag } : {}),
            fetchedAt: Date.now(),
            tools: parsed.tools,
          };

          // Generation fence: never resurrect stale data if `invalidate()` ran while in-flight.
          if (currentGen(key) === startGen) {
            await cache.set(key, snapshot);
          }
          return snapshot;
        } catch (error) {
          if (
            staleOnError &&
            cached &&
            !(error instanceof AuthenticationError) &&
            !(error instanceof AuthorizationError) &&
            !(error instanceof NetworkError && error.subtype === "cancelled")
          ) {
            return cached;
          }
          throw error;
        }
      })().finally(() => {
        if (inflight.get(inflightKey)?.controller === controller) {
          inflight.delete(inflightKey);
        }
      });

      shared = { promise, controller, waiters: 0 };
      inflight.set(inflightKey, shared);
    }

    shared.waiters++;
    const entry = shared;
    if (!signal) {
      return entry.promise.finally(() => {
        entry.waiters--;
      });
    }

    return new Promise<CatalogSnapshot>((resolve, reject) => {
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", onAbort);
        entry.waiters--;
        if (entry.waiters <= 0) {
          if (inflight.get(inflightKey) === entry) {
            inflight.delete(inflightKey);
          }
          entry.controller.abort();
        }
        reject(
          new NetworkError({
            subtype: "cancelled",
            message: "Catalog request cancelled",
            retryable: false,
            cause: signal.reason,
          }),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(
        (val) => {
          if (!done) {
            done = true;
            signal.removeEventListener("abort", onAbort);
            entry.waiters--;
            resolve(val);
          }
        },
        (err) => {
          if (!done) {
            done = true;
            signal.removeEventListener("abort", onAbort);
            entry.waiters--;
            reject(err);
          }
        },
      );
    });
  }

  return {
    async list(
      auth: AuthIdentity | null,
      queryOpts?: CatalogQueryOptions,
    ): Promise<CatalogSnapshot> {
      const { key } = cacheKeyFor(auth);
      const cached = await cache.get<CatalogSnapshot>(key);
      const isFresh = cached !== null && Date.now() - cached.fetchedAt < ttlMs;
      if (isFresh && !queryOpts?.refresh) {
        return cached;
      }
      return fetchFresh(auth, cached, queryOpts?.signal);
    },

    async get(
      name: string,
      auth: AuthIdentity | null,
      queryOpts?: CatalogQueryOptions,
    ): Promise<ToolDescriptor | null> {
      const snapshot = await this.list(auth, queryOpts);
      return snapshot.tools.find((t) => t.name === name) ?? null;
    },

    async search(
      query: string,
      auth: AuthIdentity | null,
      queryOpts?: CatalogQueryOptions,
    ): Promise<readonly ToolDescriptor[]> {
      const snapshot = await this.list(auth, queryOpts);
      return filterToolsByQuery(snapshot.tools, query);
    },

    async invalidate(auth?: AuthIdentity | null): Promise<void> {
      if (auth === undefined) {
        // Broadcast invalidation: update all in-memory metadata synchronously before awaiting async cache ops.
        globalGeneration += maxGenerationOffset() + 1;
        keyGenerations.clear();
        const keysToDelete: string[] = [];
        if (!cache.clear) {
          for (const keys of subjectKeys.values()) {
            for (const k of keys) keysToDelete.push(k);
          }
        }
        subjectKeys.clear();
        trackedKeyCount = 0;

        if (cache.clear) {
          await cache.clear();
        } else {
          for (const k of keysToDelete) await cache.delete(k);
        }
        return;
      }

      const subject = auth?.subject ?? "anonymous";
      const tracked = subjectKeys.get(subject);
      if (auth && !auth.scopes?.length && tracked && tracked.size > 0) {
        // Subject-wide invalidation: snapshot & fence synchronously before yielding on async cache deletes.
        const keysToDelete = [...tracked];
        subjectKeys.delete(subject);
        trackedKeyCount = Math.max(0, trackedKeyCount - keysToDelete.length);
        for (const k of keysToDelete) {
          bumpKeyGeneration(k);
        }
        for (const k of keysToDelete) {
          await cache.delete(k);
        }
        return;
      }

      const { key } = computeCacheKey(auth);
      bumpKeyGeneration(key);
      await cache.delete(key);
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
    ...(Array.isArray(raw.examples) ? { examples: raw.examples.filter(isPlainRecord) } : {}),
    ...(typeof raw.usageHint === "string" ? { usageHint: raw.usageHint } : {}),
    ...(http ? { http } : {}),
  };
}

/** Strictly validate declarative REST bindings to prevent SSRF, protocol injection, and path traversal. */
export function validateRemoteHttpBinding(toolName: string, raw: unknown): RemoteHttpBinding {
  if (!isPlainRecord(raw)) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Remote tool "${toolName}" has invalid http binding`,
    });
  }
  const method = raw.method;
  if (typeof method !== "string" || !ALLOWED_HTTP_METHODS.has(method as HttpMethod)) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Remote tool "${toolName}" has unsupported HTTP method "${String(method)}"`,
    });
  }
  const path = raw.path;
  if (typeof path !== "string" || !isSafeRemotePath(path)) {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Remote tool "${toolName}" has unsafe HTTP path "${String(path)}" (must be a clean relative path starting with "/")`,
    });
  }
  if (raw.payload !== undefined && raw.payload !== "query" && raw.payload !== "body") {
    throw new InternalError({
      subtype: "invalid_catalog_response",
      message: `Remote tool "${toolName}" has invalid http payload mode "${String(raw.payload)}"`,
    });
  }
  return {
    method: method as HttpMethod,
    path,
    ...(raw.payload ? { payload: raw.payload } : {}),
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

function isSafeRemotePath(path: string): boolean {
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("://") ||
    path.includes("\\") ||
    path.includes("?") ||
    path.includes("#") ||
    hasControlChars(path)
  ) {
    return false;
  }
  for (const rawSeg of path.split("/")) {
    if (rawSeg === "." || rawSeg === "..") return false;
    let decoded = rawSeg;
    for (let pass = 0; pass < 2; pass++) {
      try {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      } catch {
        return false;
      }
      if (
        decoded === "." ||
        decoded === ".." ||
        decoded.includes("/") ||
        decoded.includes("\\") ||
        decoded.includes("?") ||
        decoded.includes("#") ||
        hasControlChars(decoded)
      ) {
        return false;
      }
    }
  }
  return true;
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
