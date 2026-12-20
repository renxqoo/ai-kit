import { randomUUID } from "node:crypto";
import type { AuthResolver } from "../auth/types.js";
import { selectFromCatalog } from "../catalog/lookup.js";
import type { CatalogProvider, CatalogSnapshot } from "../catalog/types.js";
import {
  type AiKitError,
  ApiError,
  AuthenticationError,
  ConfirmationRequiredError,
  InternalError,
  NetworkError,
  PolicyError,
  toAiKitError,
  ValidationError,
} from "../errors/index.js";
import { createHttpClient, joinUrl, mergeHeaders } from "../http/client.js";
import type { ToolHttpClient, ToolHttpRequest } from "../http/types.js";
import { makeCancelledError } from "../store/concurrency.js";
import {
  assertSafeHeaderValue,
  assertSafeIdempotencyHeader,
  assertExecutionPolicy,
  isStructuredData,
} from "../tool/contract.js";
import { duration, withDeadline } from "../tool/deadline.js";
import { redactSensitive } from "../tool/redact.js";
import { filterToolsByQuery } from "../tool/search.js";
import { validateToolInput } from "../tool/validate.js";
import type {
  AnyLocalTool,
  AuthIdentity,
  StructuredData,
  ToolDescriptor,
  ToolExecutionContext,
  ToolOutput,
} from "../tool/types.js";
import { createGatewayInvoker } from "./invoker.js";
import type {
  CreateRuntimeOptions,
  InvokeHookEvent,
  InvokeRequest,
  InvokeResult,
  RuntimePlugin,
  ToolRuntime,
} from "./types.js";

/**
 * Stateless, transport-agnostic tool execution engine.
 * Owns catalog 401 refresh, validation, WritePolicy enforcement, same-origin Bearer injection,
 * singleflight 401 retry, catalog invalidation, and plugin hooks.
 */
export function createRuntime(options: CreateRuntimeOptions = {}): ToolRuntime {
  const localMap = new Map<string, AnyLocalTool>();
  for (const tool of options.tools ?? []) {
    assertExecutionPolicy(tool.descriptor);
    if (localMap.has(tool.descriptor.name)) {
      throw new InternalError({
        subtype: "duplicate_tool",
        message: `Duplicate local tool name "${tool.descriptor.name}"`,
      });
    }
    localMap.set(tool.descriptor.name, tool);
  }

  const gateway = options.catalog?.gateway;
  const baseUrl = options.baseUrl ?? gateway?.baseUrl;
  const baseOrigin = parseOrigin(baseUrl);
  const catalog = buildCatalog(localMap, options.catalog);
  const invoker = options.invoker ?? createGatewayInvoker();
  const plugins = [...(options.plugins ?? [])];
  const observers = plugins
    .filter((plugin) => plugin.onSettled)
    .map((plugin) => ({
      plugin,
      timeoutMs: duration(plugin.settleTimeoutMs ?? 1000, "settleTimeoutMs"),
    }));
  const defaultAuth = options.auth;

  async function resolveIdentity(
    resolver: AuthResolver | undefined,
    signal: AbortSignal | undefined,
    optional = false,
  ): Promise<AuthIdentity | null> {
    if (!resolver || resolver.mode === "none") return null;
    try {
      const identity = await resolver.resolve({ signal });
      if (identity || optional || resolver.required === false) return identity;
    } catch (error) {
      if (optional && !signal?.aborted && isOfflineFallbackError(error)) return null;
      throw error;
    }
    throw new AuthenticationError({
      subtype: "unauthenticated",
      message: "Not authenticated",
      hint: "Log in with OAuth 2.1 credentials and retry",
    });
  }

  /** Execute any catalog or tool action with single-attempt 401 token refresh when supported. */
  async function withAuthRefresh<T>(
    resolver: AuthResolver | undefined,
    initialIdentity: AuthIdentity | null,
    signal: AbortSignal | undefined,
    operation: (identity: AuthIdentity | null, retry: boolean) => Promise<T>,
  ): Promise<{ value: T; auth: AuthIdentity | null }> {
    async function attempt(auth: AuthIdentity | null, retry: boolean) {
      if (signal?.aborted) throw makeCancelledError("Operation cancelled", signal.reason);
      return { value: await operation(auth, retry), auth };
    }
    const subject = initialIdentity?.subject;
    const sessionId = initialIdentity?.sessionId;
    try {
      return await attempt(initialIdentity, false);
    } catch (error) {
      if (
        !(error instanceof AuthenticationError) ||
        error.code !== 401 ||
        error.retryable === false ||
        !initialIdentity ||
        !resolver?.refresh
      ) {
        throw error;
      }
      if (signal?.aborted) throw makeCancelledError("Operation cancelled", signal.reason);
      const refreshed = await resolver.refresh(initialIdentity, { signal });
      if (!refreshed) {
        throw new AuthenticationError({
          subtype: "token_expired",
          code: 401,
          message: "Session expired and token refresh failed",
          hint: "Please log in again",
          cause: error,
        });
      }
      if (refreshed.subject !== subject || refreshed.sessionId !== sessionId) {
        throw new AuthenticationError({
          subtype: "identity_changed",
          message: "The active account or session changed during refresh",
          retryable: false,
        });
      }
      // Errors from this attempt propagate directly. There is no second refresh.
      return attempt(refreshed, true);
    }
  }

  async function listTools(
    authOverride?: AuthResolver,
    opts?: { refresh?: boolean; signal?: AbortSignal; allowOffline?: boolean },
  ) {
    const resolver = authOverride ?? defaultAuth;
    if (opts?.signal?.aborted) {
      throw makeCancelledError("Tool listing cancelled", opts.signal.reason);
    }
    try {
      const initial = await resolveIdentity(resolver, opts?.signal);
      const { value: snapshot } = await withAuthRefresh(resolver, initial, opts?.signal, (id) =>
        catalog.list(id, opts),
      );
      return {
        version: snapshot.version,
        tools: snapshot.tools,
        ...(snapshot.fromCache !== undefined ? { fromCache: snapshot.fromCache } : {}),
        ...(snapshot.offlineError ? { offlineError: snapshot.offlineError } : {}),
      };
    } catch (error) {
      if (
        !opts?.allowOffline ||
        opts.refresh ||
        !localOfflineDescriptors.length ||
        !isOfflineFallbackError(error)
      ) {
        throw error;
      }
      return {
        version: "local",
        tools: localOfflineDescriptors,
        fromCache: false,
        offlineError: error,
      };
    }
  }

  const localOfflineDescriptors: readonly ToolDescriptor[] = Object.freeze(
    [...localMap.values()]
      .filter((t) => t.descriptor.requireAuth === false)
      .map((t) => t.descriptor),
  );

  function listLocalOfflineTools(): readonly ToolDescriptor[] {
    return localOfflineDescriptors;
  }

  async function describeTool(
    name: string,
    authOverride?: AuthResolver,
    opts?: { refresh?: boolean; signal?: AbortSignal },
  ) {
    if (opts?.signal?.aborted) {
      throw makeCancelledError("Tool lookup cancelled", opts.signal.reason);
    }
    const local = localMap.get(name);
    if (!options.catalog) {
      if (local && local.descriptor.requireAuth === false) {
        return local.descriptor;
      }
      const resolver = authOverride ?? defaultAuth;
      await resolveIdentity(resolver, opts?.signal);
      return local?.descriptor ?? null;
    }

    const resolver = authOverride ?? defaultAuth;
    try {
      const initial = await resolveIdentity(resolver, opts?.signal);
      const { value } = await withAuthRefresh(resolver, initial, opts?.signal, (id) =>
        catalog.get(name, id, opts),
      );
      return value;
    } catch (error) {
      // Preserve remote > local precedence when online, while keeping `requireAuth: false`
      // local tools inspectable when unauthenticated or when the remote gateway is unreachable.
      if (
        local &&
        local.descriptor.requireAuth === false &&
        !opts?.refresh &&
        isOfflineFallbackError(error)
      ) {
        return local.descriptor;
      }
      throw error;
    }
  }

  async function searchTools(
    query: string,
    authOverride?: AuthResolver,
    opts?: { refresh?: boolean; signal?: AbortSignal },
  ) {
    const listed = await listTools(authOverride, opts);
    return filterToolsByQuery(listed.tools, query);
  }

  async function invoke<T extends StructuredData = StructuredData>(
    request: InvokeRequest,
  ): Promise<InvokeResult<T>> {
    const channel = request.channel ?? "sdk";
    const started = observers.length ? performance.now() : 0;
    const startedAt = observers.length ? new Date().toISOString() : "";
    let failure: AiKitError | undefined;
    const dryRun = request.dryRun === true;
    const traceId = request.traceId ?? randomUUID();
    const resolver = request.auth ?? defaultAuth;

    let descriptor: ToolDescriptor | null = null;
    let authIdentity: AuthIdentity | null = null;
    const input = request.input === undefined ? {} : request.input;
    let redactedInput: unknown;
    let catalogVersion: string | undefined = request.catalogVersion;

    try {
      if (request.signal?.aborted) {
        throw makeCancelledError("Tool invocation cancelled", request.signal.reason);
      }
      // JavaScript SDK callers do not pass through the CLI or MCP type checks.
      for (const field of ["confirmed", "dryRun", "idempotencyKey"] as const) {
        const type = field === "idempotencyKey" ? "string" : "boolean";
        if (request[field] !== undefined && typeof request[field] !== type) {
          throw new ValidationError({
            subtype: "invalid_argument",
            message: `${field} must be a ${type}`,
            details: { param: field },
          });
        }
      }

      const localMatch = localMap.get(request.tool);
      const provided = request.descriptor?.name === request.tool ? request.descriptor : undefined;
      if (provided || !options.catalog) {
        // A local descriptor is a lookup hint. Its schema and handler must come
        // from the same registration even if the caller cached an older listing.
        const selected = provided?.source === "remote" ? provided : localMatch?.descriptor;
        const offline = selected?.source === "local" && selected.requireAuth === false;
        authIdentity =
          offline && request.offlineError instanceof AuthenticationError
            ? null
            : await resolveIdentity(resolver, request.signal, offline);
        descriptor = selected ?? null;
        if (selected?.source === "local") catalogVersion ??= "local";
      } else {
        try {
          authIdentity = await resolveIdentity(resolver, request.signal);
          const { listed, match } = await selectFromCatalog(
            async (refresh) => {
              const result = await withAuthRefresh(resolver, authIdentity, request.signal, (id) =>
                catalog.list(id, { refresh, signal: request.signal }),
              );
              authIdentity = result.auth;
              return result.value;
            },
            (tools) => tools.find((t) => t.name === request.tool),
          );
          catalogVersion = listed.version;
          descriptor = match?.source === "local" ? (localMatch?.descriptor ?? null) : match;
        } catch (error) {
          if (localMatch?.descriptor.requireAuth === false && isOfflineFallbackError(error)) {
            if (error instanceof AuthenticationError) authIdentity = null;
            descriptor = localMatch.descriptor;
            catalogVersion ??= "local";
          } else {
            throw error;
          }
        }
      }

      if (!descriptor) {
        throw new ApiError({
          subtype: "tool_not_found",
          code: 404,
          message: `Unknown or unavailable tool "${request.tool}"`,
          hint: "List available tools to inspect currently enabled commands for this account",
        });
      }

      // Callers may supply their own descriptor or CatalogProvider.
      assertExecutionPolicy(descriptor);
      const sensitiveFields =
        descriptor.policy.mode === "write" ? descriptor.policy.sensitiveFields : undefined;
      // Redact IMMEDIATELY before validation so `plugin.onError` NEVER observes raw secrets.
      redactedInput = sensitiveFields?.length ? redactSensitive(input, sensitiveFields) : input;

      const localTool = descriptor.source === "local" ? localMatch : undefined;
      const validated = await validateToolInput(descriptor.inputSchema, input, localTool?.schema);

      redactedInput = sensitiveFields?.length
        ? redactSensitive(validated, sensitiveFields)
        : validated;

      const idempotencyKey = enforceWritePolicy(descriptor, {
        dryRun,
        confirmed: request.confirmed === true,
        idempotencyKey: request.idempotencyKey,
      });

      const makeHookEvent = (auth: AuthIdentity | null): InvokeHookEvent =>
        Object.freeze({
          tool: descriptor!,
          redactedInput,
          channel,
          dryRun,
          traceId,
          auth,
        });

      const authorize = async (event: InvokeHookEvent) => {
        for (const plugin of plugins) {
          if (plugin.beforeInvoke) await plugin.beforeInvoke(event);
        }
      };
      // A rejection by an authorization hook must never initiate a credential retry.
      await authorize(makeHookEvent(authIdentity));

      const canReplay =
        dryRun ||
        descriptor.policy.mode === "read" ||
        (descriptor.policy.retryOn401 === true && !!idempotencyKey);

      const refresh = canReplay ? resolver : undefined;
      const execute = (signal?: AbortSignal) =>
        withAuthRefresh(refresh, authIdentity, signal, async (auth, retry) => {
          authIdentity = auth;
          const eventForAttempt = makeHookEvent(auth);
          if (retry) {
            await authorize(eventForAttempt);
            if (signal?.aborted) throw makeCancelledError("Operation cancelled", signal.reason);
          }
          const http = createAttemptHttpClient({
            baseUrl,
            baseOrigin,
            timeoutMs: options.timeoutMs,
            maxResponseBytes: options.maxResponseBytes,
            fetchImpl: options.fetch ?? gateway?.fetch,
            descriptor: descriptor!,
            auth,
            idempotencyKey,
            signal,
            plugins,
            hookEvent: eventForAttempt,
          });

          const ctx: ToolExecutionContext = Object.freeze({
            ...(request.onProgress ? { onProgress: request.onProgress } : {}),
            http: localTool && dryRun ? wrapReadOnlyHttp(http) : http,
            auth,
            channel,
            dryRun,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            ...(signal ? { signal } : {}),
            traceId,
          });
          if (localTool) {
            if (dryRun) {
              if (localTool.dryRunPreview) {
                const preview = await (
                  localTool.dryRunPreview as (
                    c: ToolExecutionContext,
                    i: Record<string, unknown>,
                  ) => Promise<ToolOutput> | ToolOutput
                )(ctx, validated);
                return { ...preview, meta: { ...preview.meta, dryRun: true } };
              }
              return {
                data: { preview: redactedInput as Record<string, unknown> },
                meta: { dryRun: true },
              };
            }
            return await (
              localTool.run as (
                c: ToolExecutionContext,
                i: Record<string, unknown>,
              ) => Promise<ToolOutput> | ToolOutput
            )(ctx, validated);
          }

          return await invoker.invoke(descriptor!, validated, { ...ctx, catalogVersion });
        });

      const limit = localTool?.executionLimit?.(validated as never);
      const executed = limit
        ? await withDeadline(limit, request.signal, execute)
        : await execute(request.signal);
      let output = executed.value;
      const finalEvent = makeHookEvent(authIdentity);

      for (const plugin of plugins) {
        if (plugin.afterInvoke) {
          const next = await plugin.afterInvoke(output, finalEvent);
          if (next) output = next;
        }
      }

      if (!isStructuredData(output.data)) {
        throw new InternalError({
          subtype: "contract_violation",
          message: `Tool "${descriptor.name}" must return structured data (object, array, or null)`,
        });
      }

      return {
        ok: true,
        tool: descriptor.name,
        data: output.data as T,
        ...(output.meta ? { meta: output.meta } : {}),
      };
    } catch (rawError) {
      const error =
        descriptor?.policy?.mode === "write" &&
        !dryRun &&
        rawError instanceof AuthenticationError &&
        rawError.code === 401
          ? new AuthenticationError({
              subtype: rawError.subtype,
              code: 401,
              message: rawError.message,
              details: rawError.details,
              hint: "Check whether the write took effect before resubmitting it. Reuse the original idempotency key if supplied.",
              retryable: false,
              cause: rawError,
            })
          : toAiKitError(rawError);
      failure = error;

      if (
        catalog.invalidate &&
        ((error instanceof PolicyError && error.subtype === "tool_disabled") ||
          (error instanceof ApiError && error.details?.catalogOutdated))
      ) {
        await catalog.invalidate(authIdentity).catch(() => {});
      }

      if (descriptor) {
        const hookEvent: InvokeHookEvent = Object.freeze({
          tool: descriptor,
          redactedInput,
          channel,
          dryRun,
          traceId,
          auth: authIdentity,
        });
        for (const plugin of plugins) {
          if (plugin.onError) {
            try {
              await plugin.onError(error, hookEvent);
            } catch {
              // Error observers must never mask the primary failure.
            }
          }
        }
      }

      return { ok: false, tool: request.tool, error };
    } finally {
      if (observers.length) {
        const record = Object.freeze({
          tool: request.tool,
          traceId,
          channel,
          dryRun,
          startedAt,
          durationMs: performance.now() - started,
          subject: authIdentity?.subject ?? null,
          ok: !failure,
          ...(failure
            ? { error: Object.freeze({ category: failure.category, subtype: failure.subtype }) }
            : {}),
        });
        // A slow audit sink cannot prevent another sink from seeing the event.
        await Promise.allSettled(
          observers.map(({ plugin, timeoutMs }) =>
            withDeadline({ timeoutMs }, undefined, async (signal) =>
              plugin.onSettled!(record, signal),
            ),
          ),
        );
      }
    }
  }

  return {
    catalog,
    defaultAuth,
    invoke,
    listTools,
    describeTool,
    searchTools,
    listLocalOfflineTools,
  };
}

function isOfflineFallbackError(
  error: unknown,
): error is AuthenticationError | NetworkError | ApiError {
  if (error instanceof AuthenticationError) return true;
  if (error instanceof NetworkError)
    return error.subtype !== "cancelled" && error.retryable !== false;
  return error instanceof ApiError && error.retryable === true && (error.code ?? 0) >= 500;
}

function enforceWritePolicy(
  tool: ToolDescriptor,
  state: { dryRun: boolean; confirmed: boolean; idempotencyKey?: string },
): string | undefined {
  if (state.dryRun && (tool.policy.mode !== "write" || tool.policy.dryRun !== true)) {
    throw new PolicyError({
      subtype: "dry_run_not_supported",
      message: `Tool "${tool.name}" does not support dry-run execution`,
    });
  }
  if (tool.policy.mode !== "write" || state.dryRun) return;
  if (tool.policy.confirmation === "required" && !state.confirmed) {
    throw new ConfirmationRequiredError({
      subtype: "high_risk_write",
      message: `Tool "${tool.name}" is a write operation and requires explicit confirmation`,
      hint: "Review the parameters (or run with dry-run first), then confirm to proceed",
    });
  }
  if (tool.policy.idempotency === "required" && !state.idempotencyKey?.trim()) {
    throw new ValidationError({
      subtype: "missing_idempotency_key",
      message: `Tool "${tool.name}" requires an idempotencyKey for safe retries`,
      details: { param: "idempotencyKey" },
    });
  }
  if (state.idempotencyKey === undefined) return;
  assertSafeHeaderValue(state.idempotencyKey, "idempotencyKey");
  return state.idempotencyKey.trim();
}

interface AttemptHttpParams {
  baseUrl?: string;
  baseOrigin: string | null;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  descriptor: ToolDescriptor;
  auth: AuthIdentity | null;
  idempotencyKey?: string;
  signal?: AbortSignal;
  plugins: readonly RuntimePlugin[];
  hookEvent: InvokeHookEvent;
}

function createAttemptHttpClient(params: AttemptHttpParams): ToolHttpClient {
  return createHttpClient({
    baseUrl: params.baseUrl,
    timeoutMs: params.timeoutMs,
    maxResponseBytes: params.maxResponseBytes,
    fetch: params.fetchImpl,
    beforeRequest: async (rawReq) => {
      let current: ToolHttpRequest = withRequestSignal(
        { ...rawReq, headers: { ...rawReq.headers } },
        params.signal,
      );

      // Strictly scope gateway Bearer token to the configured `baseUrl` origin (防 SSRF token leak).
      if (
        params.auth?.token &&
        isSameOriginTarget(params.baseUrl, params.baseOrigin, current.path)
      ) {
        const hasExplicitAuth = Object.keys(current.headers ?? {}).some(
          (k) => k.toLowerCase() === "authorization",
        );
        if (!hasExplicitAuth) {
          current.headers = {
            ...current.headers,
            authorization: `Bearer ${params.auth.token}`,
          };
        }
      }

      const policy = params.descriptor.policy;
      const headerName =
        policy.mode === "write" ? (policy.idempotencyHeader ?? "idempotency-key") : undefined;
      const replay =
        policy.mode === "write" && policy.retryOn401 === true && !params.hookEvent.dryRun;
      if (params.idempotencyKey && headerName && current.method !== "GET") {
        assertSafeIdempotencyHeader(headerName);
        const lowerHeader = headerName.toLowerCase();
        const alreadySet = Object.keys(current.headers ?? {}).some(
          (k) => k.toLowerCase() === lowerHeader,
        );
        if (!alreadySet) {
          current.headers = { ...current.headers, [headerName]: params.idempotencyKey };
        }
      }

      for (const plugin of params.plugins) {
        if (plugin.beforeHttp) {
          const signal = current.signal;
          current = withRequestSignal(await plugin.beforeHttp(current, params.hookEvent), signal);
        }
      }
      if (replay && headerName && current.method !== "GET") {
        // Check the exact normalized headers that the HTTP client will send after all plugins.
        const headers = mergeHeaders(current.headers);
        if (!params.idempotencyKey || headers[headerName.toLowerCase()] !== params.idempotencyKey) {
          throw new PolicyError({
            subtype: "idempotency_key_mismatch",
            message: "A replayable write must send the original idempotency key",
            retryable: false,
          });
        }
        return { ...current, headers };
      }
      return current;
    },
  });
}

/** Request and plugin cancellation can shorten the invocation, never extend it. */
function withRequestSignal(request: ToolHttpRequest, parent?: AbortSignal): ToolHttpRequest {
  if (!parent || request.signal === parent) return request;
  return {
    ...request,
    signal: request.signal ? AbortSignal.any([parent, request.signal]) : parent,
  };
}

function isSameOriginTarget(
  baseUrl: string | undefined,
  baseOrigin: string | null,
  path: string,
): boolean {
  if (!baseOrigin || !baseUrl) return false;
  try {
    return new URL(joinUrl(baseUrl, path)).origin === baseOrigin;
  } catch {
    return false;
  }
}

function parseOrigin(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return null;
  }
}

function wrapReadOnlyHttp(http: ToolHttpClient): ToolHttpClient {
  const deny = async (): Promise<never> => {
    throw new PolicyError({
      subtype: "dry_run_write_blocked",
      message: "Non-GET HTTP requests are forbidden during dry-run",
    });
  };
  return {
    request: (req) => (req.method === "GET" ? http.request(req) : deny()),
    get: http.get,
    post: deny,
    put: deny,
    patch: deny,
    delete: deny,
  };
}

function buildCatalog(
  localMap: ReadonlyMap<string, AnyLocalTool>,
  remoteCatalog?: CatalogProvider,
): CatalogProvider {
  const localDescriptors = [...localMap.values()].map((t) => t.descriptor);

  if (!remoteCatalog) {
    const staticSnapshot: CatalogSnapshot = Object.freeze({
      version: "local",
      fetchedAt: Date.now(),
      fromCache: false,
      tools: Object.freeze(localDescriptors),
    });
    return {
      async list() {
        return staticSnapshot;
      },
      async get(name) {
        return localMap.get(name)?.descriptor ?? null;
      },
      async search(query) {
        return filterToolsByQuery(localDescriptors, query);
      },
    };
  }

  const listRemote: CatalogProvider["list"] = async (auth, opts) => {
    const remote = await remoteCatalog.list(auth, opts);
    for (const tool of remote.tools) assertExecutionPolicy(tool);
    return remote;
  };
  return {
    gateway: remoteCatalog.gateway,
    async list(auth, opts) {
      const remote = await listRemote(auth, opts);
      if (localDescriptors.length === 0) return remote;
      const merged = new Map<string, ToolDescriptor>();
      for (const tool of localDescriptors) merged.set(tool.name, tool);
      for (const tool of remote.tools) merged.set(tool.name, tool);
      return { ...remote, tools: [...merged.values()] };
    },
    async get(name, auth, opts) {
      const local = localMap.get(name);
      if (!local) {
        const tool = await remoteCatalog.get(name, auth, opts);
        if (tool) assertExecutionPolicy(tool);
        return tool;
      }
      // A local match is a hit in a hybrid listing. Check for a remote override
      // without treating a remote-only miss as a reason to force another fetch.
      const remote = await listRemote(auth, opts);
      return remote.tools.find((tool) => tool.name === name) ?? local.descriptor;
    },
    async search(query, auth, opts) {
      const snapshot = await this.list(auth, opts);
      return filterToolsByQuery(snapshot.tools, query);
    },
    invalidate: remoteCatalog.invalidate ? (auth) => remoteCatalog.invalidate!(auth) : undefined,
  };
}
