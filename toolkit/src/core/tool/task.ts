import * as z from "zod";
import { InternalError, NetworkError, ValidationError } from "../errors/index.js";
import { observer, sleepAbortable } from "../store/concurrency.js";
import { assertValidToolName } from "./contract.js";
import { duration, withDeadline } from "./deadline.js";
import { defineTool, type DefineToolOptions } from "./define.js";
import { invalidOutcome, resolveOutcome, type TaskSnapshot, type TaskProgress } from "./outcome.js";
import type {
  AnyLocalTool,
  StructuredData,
  ToolExecutionContext,
  ToolOutput,
  WritePolicy,
} from "./types.js";

type MaybePromise<T> = T | Promise<T>;
const taskId = z.string().refine((id) => Boolean(id.trim()), "Expected a task ID");

export interface WaitForTaskOptions<T extends StructuredData = StructuredData> {
  id: string;
  status: (id: string, signal: AbortSignal) => MaybePromise<TaskSnapshot<T>>;
  signal?: AbortSignal;
  timeoutMs?: number;
  intervalMs?: number;
  onProgress?: (event: TaskProgress) => void;
}

function checkTask<T extends StructuredData>(task: TaskSnapshot<T>, id?: string) {
  if (!taskId.safeParse(task?.id).success || (id !== undefined && task.id !== id)) invalidOutcome();
  if (
    task.progress !== undefined &&
    (!Number.isFinite(task.progress) || task.progress < 0 || task.progress > 100)
  )
    invalidOutcome();
  if (task.state !== "queued" && task.state !== "running" && task.state !== "cancelled") {
    resolveOutcome(task);
  }
  return task;
}

function waitLimit(id: string, timeoutMs: number) {
  return {
    timeoutMs,
    onTimeout: () =>
      new NetworkError({
        subtype: "task_timeout",
        message: "Timed out waiting for the task",
        retryable: false,
        details: { taskId: id },
      }),
  };
}

/** Poll sequentially. A timeout or caller abort ends observation, never cancels the remote task. */
export async function waitForTask<T extends StructuredData = StructuredData>(
  options: WaitForTaskOptions<T>,
): Promise<ToolOutput<T>> {
  const { id, status, signal, onProgress } = options;
  if (!taskId.safeParse(id).success)
    throw new ValidationError({ subtype: "invalid_argument", message: "Expected a task ID" });
  const timeoutMs = duration(options.timeoutMs ?? 60_000, "timeoutMs");
  const intervalMs = duration(options.intervalMs ?? 1_000, "intervalMs");
  return withDeadline(waitLimit(id, timeoutMs), signal, (stopped) =>
    poll(id, stopped, status.bind(options), intervalMs, observer(onProgress?.bind(options))),
  );
}

async function poll<T extends StructuredData>(
  id: string,
  stopped: AbortSignal,
  status: WaitForTaskOptions<T>["status"],
  intervalMs: number,
  onProgress?: WaitForTaskOptions<T>["onProgress"],
): Promise<ToolOutput<T>> {
  let last: TaskProgress | undefined;
  while (true) {
    stopped.throwIfAborted();
    const response = await status(id, stopped);
    stopped.throwIfAborted();
    const task = checkTask(response, id);
    if (task.state === "failed" || task.state === "cancelled") return resolveOutcome(task);
    if (last?.state !== task.state || last.progress !== task.progress) {
      last = {
        id,
        state: task.state,
        ...(task.progress !== undefined ? { progress: task.progress } : {}),
      };
      onProgress?.({ ...last });
    }
    if (task.state === "succeeded") return resolveOutcome(task);
    await sleepAbortable(intervalMs, stopped);
  }
}

export interface DefineTaskOptions<
  Schema extends z.ZodObject,
  T extends StructuredData = StructuredData,
> extends Omit<DefineToolOptions<Schema>, "run" | "policy" | "input"> {
  input: Schema;
  policy?: WritePolicy;
  start: (
    ctx: ToolExecutionContext,
    input: Parameters<DefineToolOptions<Schema>["run"]>[1],
  ) => MaybePromise<TaskSnapshot<T>>;
  status: (ctx: ToolExecutionContext, id: string) => MaybePromise<TaskSnapshot<T>>;
  cancel?: (ctx: ToolExecutionContext, id: string) => MaybePromise<TaskSnapshot<T>>;
  intervalMs?: number;
  /** Upper bound on one wait, including status requests. */
  timeoutMs?: number;
}

/** Four ordinary tools so existing SDK, CLI and MCP dispatch and write policies still apply. */
export function defineTask<Schema extends z.ZodObject, T extends StructuredData = StructuredData>(
  options: DefineTaskOptions<Schema, T>,
) {
  const { name, intervalMs, timeoutMs, policy } = options;
  assertValidToolName(name);
  if (policy !== undefined && policy?.mode !== "write") {
    throw new InternalError({
      subtype: "invalid_policy",
      message: `Task "${name}" requires a write policy`,
    });
  }
  const start = options.start.bind(options);
  const status = options.status.bind(options);
  const cancel = options.cancel?.bind(options);
  const limit = duration(timeoutMs ?? 60_000, "timeoutMs");
  if (intervalMs !== undefined) duration(intervalMs, "intervalMs");
  const common = {
    group: options.group ?? name,
    requireAuth: options.requireAuth,
    openWorld: options.openWorld,
  };
  const byId = z.strictObject({ id: taskId });
  const tools: AnyLocalTool[] = [
    defineTool<Schema>({
      ...common,
      name: name + ".start",
      input: options.input,
      description: options.description,
      examples: options.examples,
      usageHint: options.usageHint,
      positionalArgs: options.positionalArgs,
      executionLimit: options.executionLimit?.bind(options),
      dryRunPreview: options.dryRunPreview?.bind(options),
      policy: policy ?? { mode: "write", confirmation: "required" },
      run: async (ctx, input) => ({ data: checkTask(await start(ctx, input)) }),
    }),
    defineTool({
      ...common,
      name: name + ".status",
      description: "Check task state and progress",
      input: byId,
      positionalArgs: ["id"],
      run: async (ctx, { id }) => ({ data: checkTask(await status(ctx, id), id) }),
    }),
    defineTool({
      ...common,
      name: name + ".wait",
      description: "Wait for completion and return the final result",
      input: byId.extend({ timeoutMs: z.int().min(1).max(limit).optional() }),
      positionalArgs: ["id"],
      executionLimit: ({ id, timeoutMs }) => waitLimit(id, timeoutMs ?? limit),
      run: (ctx, { id }) =>
        poll(id, ctx.signal!, (key) => status(ctx, key), intervalMs ?? 1000, ctx.onProgress),
    }),
  ];
  if (cancel)
    tools.push(
      defineTool({
        ...common,
        name: name + ".cancel",
        description: "Request cancellation of a task",
        input: byId,
        positionalArgs: ["id"],
        policy: {
          mode: "write",
          confirmation: "required",
          dryRun: true,
          idempotency: policy?.idempotency,
          idempotencyHeader: policy?.idempotencyHeader,
        },
        run: async (ctx, { id }) => ({ data: checkTask(await cancel(ctx, id), id) }),
      }),
    );
  return tools;
}
