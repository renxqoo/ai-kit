import { randomUUID } from "node:crypto";
import { createCapacity, positiveLimit, checkBytes } from "../http/limits.js";
import { selectFromCatalog } from "../catalog/lookup.js";
import {
  type AiKitError,
  ApiError,
  AuthenticationError,
  ConfirmationRequiredError,
  NetworkError,
  PolicyError,
  toAiKitError,
  ValidationError,
} from "../errors/index.js";
import { makeCancelledError, sleepAbortable } from "../store/concurrency.js";
import {
  normalizeIdempotencyKey,
  assertExecutionPolicy,
  checkReadRetries,
} from "../tool/contract.js";
import { duration, withDeadline } from "../tool/deadline.js";
import { measureJsonBytes } from "../tool/json.js";
import { redactSensitive } from "../tool/redact.js";
import { cloneReplayInput } from "./replay.js";
import { validateToolInput } from "../tool/validate.js";
import type {
  AuthIdentity,
  RegisteredLocalTool,
  StructuredData,
  ToolDescriptor,
  ToolExecutionContext,
  ToolOutput,
} from "../tool/types.js";
import { createContextFactory } from "./context.js";
import { createDiscovery } from "./discovery.js";
import {
  isOfflineFallbackError,
  refreshOnce,
  resolveIdentity,
  withAuthRefresh,
} from "./identity.js";
import { createGatewayInvoker } from "./invoker.js";
import { snapshotOutput } from "./output.js";
import type {
  CreateRuntimeOptions,
  InvokeHookEvent,
  InvokeRequest,
  InvokeResult,
  ToolRuntime,
} from "./types.js";

export const DEFAULT_MAX_CONCURRENT_INVOCATIONS = 512;

/** Coordinate tool selection, input validation, write policy, execution and hooks. */
export function createRuntime(options: CreateRuntimeOptions = {}): ToolRuntime {
  const acquire = createCapacity(
    options.maxConcurrentInvocations ?? DEFAULT_MAX_CONCURRENT_INVOCATIONS,
    "maxConcurrentInvocations",
  );
  const maxInputBytes = positiveLimit(options.maxInputBytes ?? 24 * 1024 * 1024, "maxInputBytes");
  const { localMap, discovery } = createDiscovery(options);
  const { catalog, defaultAuth } = discovery;
  const invoker = options.invoker ?? createGatewayInvoker();
  const plugins = [...(options.plugins ?? [])];
  const createContext = createContextFactory(options, plugins);
  const observers = plugins
    .filter((plugin) => plugin.onSettled)
    .map((plugin) => ({
      plugin,
      timeoutMs: duration(plugin.settleTimeoutMs ?? 1000, "settleTimeoutMs"),
    }));

  async function invoke<T extends StructuredData = StructuredData>(
    request: InvokeRequest,
  ): Promise<InvokeResult<T>> {
    const channel = request.channel ?? "sdk";
    const started = observers.length ? performance.now() : 0;
    const startedAt = observers.length ? new Date().toISOString() : "";
    let attempts = 0;
    let release: (() => void) | undefined;
    let pending: Promise<unknown> | undefined;
    let failure: AiKitError | undefined;
    const dryRun = request.dryRun === true;
    const traceId = request.traceId ?? randomUUID();
    const resolver = request.auth ?? defaultAuth;

    let selectedTool: ToolDescriptor | null = null;
    let authIdentity: AuthIdentity | null = null;
    const input = request.input === undefined ? {} : request.input;
    let redactedInput: unknown;
    let catalogVersion: string | undefined = request.catalogVersion;

    const makeHookEvent = (tool: ToolDescriptor, auth: AuthIdentity | null): InvokeHookEvent =>
      Object.freeze({ tool, redactedInput, channel, dryRun, traceId, auth });

    try {
      if (request.signal?.aborted) {
        throw makeCancelledError("Tool invocation cancelled", request.signal.reason);
      }
      release = acquire();
      if (!release)
        throw new NetworkError({
          code: 503,
          subtype: "capacity_exceeded",
          message: "Maximum concurrent invocations reached",
          retryable: true,
        });
      let size: number;
      try {
        size = measureJsonBytes(input, maxInputBytes);
      } catch (cause) {
        throw new ValidationError({
          subtype: "invalid_argument",
          message: "Tool input must be JSON-serializable",
          details: { param: "input" },
          cause,
        });
      }
      checkBytes(size, maxInputBytes, "input");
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
            : await resolveIdentity(resolver, request.signal, offline, {
                tool: request.tool,
                dryRun,
              });
        selectedTool = selected ?? null;
        if (selected?.source === "local") catalogVersion ??= "local";
      } else {
        try {
          authIdentity = await resolveIdentity(resolver, request.signal);
          const { listed, match } = await selectFromCatalog(
            (refresh) =>
              withAuthRefresh(resolver, authIdentity, request.signal, (id) => {
                // A refreshed catalog attempt can fail into local offline dispatch.
                authIdentity = id;
                return catalog.list(id, { refresh, signal: request.signal });
              }),
            (tools) => tools.find((t) => t.name === request.tool),
          );
          catalogVersion = listed.version;
          selectedTool = match?.source === "local" ? (localMatch?.descriptor ?? null) : match;
        } catch (error) {
          if (localMatch?.descriptor.requireAuth === false && isOfflineFallbackError(error)) {
            if (error instanceof AuthenticationError) authIdentity = null;
            selectedTool = localMatch.descriptor;
            catalogVersion ??= "local";
          } else {
            throw error;
          }
        }
      }

      const descriptor = selectedTool;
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

      const registered = descriptor.source === "local" ? localMatch : undefined;
      const replayWrite =
        !dryRun && descriptor.policy.mode === "write" && descriptor.policy.retryOn401 === true;
      const parsed = await validateToolInput(
        descriptor.inputSchema,
        replayWrite ? cloneReplayInput(input) : input,
        registered?.schema,
      );
      // A transform can return objects retained by application code. Snapshot
      // them once before hooks or handlers can change the next attempt.
      const validated = replayWrite && registered?.schema ? cloneReplayInput(parsed) : parsed;
      // The validated value is private. Hooks, limit calculators and each
      // execution attempt receive separate copies for a replayable write.
      const attemptInput = () => (replayWrite ? cloneReplayInput(validated) : validated);
      // The validated input and all callbacks come from the same registration.
      const localTool = registered as RegisteredLocalTool | undefined;

      redactedInput = sensitiveFields?.length
        ? redactSensitive(validated, sensitiveFields)
        : attemptInput();

      const idempotencyKey = enforceWritePolicy(descriptor, {
        dryRun,
        confirmed: request.confirmed === true,
        idempotencyKey: request.idempotencyKey,
      });

      const authorize = async (event: InvokeHookEvent) => {
        for (const plugin of plugins) {
          if (plugin.beforeInvoke) await plugin.beforeInvoke(event);
        }
      };
      // A rejection by an authorization hook must never initiate a credential retry.
      await authorize(makeHookEvent(descriptor, authIdentity));

      const canReplay =
        dryRun ||
        descriptor.policy.mode === "read" ||
        (descriptor.policy.retryOn401 === true && !!idempotencyKey);

      const retries =
        descriptor.policy.mode === "read" ? checkReadRetries(localTool?.readRetries) : 0;
      const dispatch = async (signal?: AbortSignal): Promise<ToolOutput> => {
        const refresh = refreshOnce(canReplay ? resolver : undefined, authIdentity, signal);
        let used = 0;
        for (;;) {
          if (signal?.aborted) throw makeCancelledError("Operation cancelled", signal.reason);
          const event = makeHookEvent(descriptor, authIdentity);
          // First authorization precedes the limit calculator. Retry checks are
          // outside the provider catch so a hook failure can never trigger a replay.
          if (attempts) {
            await authorize(event);
            if (signal?.aborted) throw makeCancelledError("Operation cancelled", signal.reason);
          }
          const ctx = createContext(event, request, idempotencyKey, signal);
          const data = attemptInput();
          attempts++;
          try {
            return localTool
              ? await runLocal(localTool, ctx, data, redactedInput)
              : await invoker.invoke(descriptor, data, { ...ctx, catalogVersion });
          } catch (error) {
            const transient =
              error instanceof NetworkError ||
              (error instanceof ApiError && (error.code ?? 0) >= 500);
            if (transient && error.retryable && used < retries)
              await sleepAbortable(100 * 2 ** used++, signal);
            else authIdentity = await refresh(error);
          }
        }
      };
      const execute = (signal?: AbortSignal) => (pending = dispatch(signal));
      const limit = localTool?.executionLimit?.(attemptInput());
      let output = limit
        ? await withDeadline(limit, request.signal, execute)
        : await execute(request.signal);
      const finalEvent = makeHookEvent(descriptor, authIdentity);

      for (const plugin of plugins) {
        if (plugin.afterInvoke) {
          const next = await plugin.afterInvoke(output, finalEvent);
          if (next) output = next;
        }
      }

      const { data, meta } = snapshotOutput(
        descriptor.name,
        output,
        descriptor.policy.mode === "write" && !dryRun,
      );
      return {
        ok: true,
        tool: descriptor.name,
        data: data as T,
        ...(meta ? { meta } : {}),
      };
    } catch (rawError) {
      const error = invocationFailure(
        rawError,
        selectedTool?.policy?.mode === "write" && !dryRun,
        attempts,
      );
      failure = error;

      try {
        if (
          catalog.invalidate &&
          ((error instanceof PolicyError && error.subtype === "tool_disabled") ||
            (error instanceof ApiError && error.details?.catalogOutdated))
        ) {
          await catalog.invalidate(authIdentity);
        }
      } catch {
        // Neither reading provider diagnostics nor cache cleanup may mask the tool error.
      }

      if (selectedTool) {
        const hookEvent = makeHookEvent(selectedTool, authIdentity);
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
      // A deadline can settle the caller before a handler honors cancellation.
      if (release) {
        if (pending) void pending.then(release, release);
        else release();
      }
      if (observers.length) {
        const record = Object.freeze({
          tool: request.tool,
          traceId,
          channel,
          dryRun,
          startedAt,
          attempts,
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

  return { ...discovery, invoke };
}

async function runLocal(
  tool: RegisteredLocalTool,
  ctx: ToolExecutionContext,
  input: Record<string, unknown>,
  redactedInput: unknown,
): Promise<ToolOutput> {
  if (!ctx.dryRun) return tool.run(ctx, input);
  if (!tool.dryRunPreview) return { data: { preview: redactedInput }, meta: { dryRun: true } };
  const preview = await tool.dryRunPreview(ctx, input);
  return { ...preview, meta: { ...preview.meta, dryRun: true } };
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
  return normalizeIdempotencyKey(state.idempotencyKey);
}

function invocationFailure(cause: unknown, committedWrite: boolean, attempts: number): AiKitError {
  const error = toAiKitError(cause);
  if (!committedWrite) return error;
  const failureType =
    error instanceof AuthenticationError && error.code === 401
      ? AuthenticationError
      : attempts > 0 && error instanceof NetworkError
        ? NetworkError
        : attempts > 0 && error instanceof ApiError && (error.code ?? 0) >= 500
          ? ApiError
          : undefined;
  if (!failureType) return error;
  let details;
  try {
    details = error.details;
  } catch {
    // A provider's optional diagnostics must not replace the failed write.
  }
  return new failureType({
    subtype: error.subtype,
    code: error.code,
    message: error.message,
    details,
    hint: "Check whether the write took effect before resubmitting it. Reuse the original idempotency key if supplied.",
    retryable: false,
    cause: error,
  });
}
