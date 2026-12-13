import { ApiError, InternalError } from "../errors/index.js";
import { isStructuredData } from "./contract.js";
import type { StructuredData, ToolMeta, ToolOutput } from "./types.js";

/** A provider explicitly translates its own response here. Ordinary ToolOutput.data stays opaque. */
export type ToolOutcome<T extends StructuredData = StructuredData> =
  | { state: "succeeded"; data: T; meta?: ToolMeta }
  | { state: "failed"; message: string; subtype?: string }
  | { state: "queued" | "running" | "cancelled"; id: string };

export type TaskSnapshot<T extends StructuredData = StructuredData> = ToolOutcome<T> & {
  id: string;
  /** Percent, from 0 through 100. Omit when the provider has no estimate. */
  progress?: number;
};

export interface TaskProgress {
  id: string;
  state: "queued" | "running" | "succeeded";
  progress?: number;
}

export function invalidOutcome(): never {
  throw new InternalError({
    subtype: "invalid_outcome",
    message: "Expected a valid tool outcome with an explicit state",
  });
}

/** Use when callers expect a completed operation. Pending work must be resumed by ID. */
export function resolveOutcome<T extends StructuredData = StructuredData>(
  outcome: ToolOutcome<T>,
): ToolOutput<T> {
  switch (outcome?.state) {
    case "succeeded":
      if (!isStructuredData(outcome.data)) invalidOutcome();
      return { data: outcome.data, ...(outcome.meta ? { meta: outcome.meta } : {}) };
    case "failed":
      if (typeof outcome.message !== "string" || !outcome.message.trim()) invalidOutcome();
      throw new ApiError({
        subtype: outcome.subtype ?? "operation_failed",
        message: outcome.message,
        ...("id" in outcome && typeof outcome.id === "string"
          ? { details: { taskId: outcome.id, state: outcome.state } }
          : {}),
      });
    case "queued":
    case "running":
    case "cancelled": {
      if (typeof outcome.id !== "string" || !outcome.id.trim()) invalidOutcome();
      const cancelled = outcome.state === "cancelled";
      throw new ApiError({
        subtype: cancelled ? "task_cancelled" : "task_pending",
        message: cancelled
          ? "The task was cancelled"
          : "The task has not completed. Check its status by ID.",
        details: { taskId: outcome.id, state: outcome.state },
        retryable: false,
      });
    }
    default:
      return invalidOutcome();
  }
}
