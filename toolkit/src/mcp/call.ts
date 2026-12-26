import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  type AiKitError,
  ApiError,
  serializeError,
  ValidationError,
} from "../core/errors/index.js";
import type { InvokeRequest, ToolRuntime } from "../core/runtime/index.js";
import type { ToolDescriptor } from "../core/tool/contract-entry.js";

export type ToolList = Awaited<ReturnType<ToolRuntime["listTools"]>>;
export type ToolArguments = Pick<
  InvokeRequest,
  "input" | "dryRun" | "confirmed" | "idempotencyKey"
>;

export interface Dispatch {
  usesMeta(tools: ToolList["tools"]): boolean;
  load(refresh: boolean): Promise<ToolList>;
  invoke(
    listed: ToolList,
    descriptor: ToolDescriptor,
    args: ToolArguments,
  ): Promise<CallToolResult>;
}

export function unavailableTool(
  name: string,
  hint = "Call tools/list to inspect currently enabled tools",
) {
  return new ApiError({
    subtype: "tool_not_found",
    code: 404,
    message: `Unknown or unavailable tool "${name}"`,
    hint,
  });
}

export function assertOptionalBoolean(value: unknown, param: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: `\`${param}\` must be a boolean`,
      details: { param },
    });
  }
  return value;
}

export function assertOptionalString(value: unknown, param: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: `\`${param}\` must be a string`,
      details: { param },
    });
  }
  return value;
}

// The published envelope and the dispatcher must recognize the same fields.
// Silently dropping a direct-mode _dryRun here would turn a preview into a commit.
export const META_CONTROLS = {
  dryRun: {
    type: "boolean",
    description: "Preview write operations without mutating state",
  },
  confirmed: {
    type: "boolean",
    description: "Set true only after user explicitly confirms a high-risk write",
  },
  idempotencyKey: {
    type: "string",
    description: "Caller-owned idempotency key for write operations",
  },
};

export function formatInvokeResult(
  result: Awaited<ReturnType<ToolRuntime["invoke"]>>,
): CallToolResult {
  if (!result.ok) return errorResult(result.error);
  return structuredResult({
    ok: true,
    tool: result.tool,
    data: result.data,
    ...(result.meta ? { meta: result.meta } : {}),
  });
}

export function structuredResult(structured: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

export function errorResult(error: AiKitError): CallToolResult {
  return {
    isError: true,
    ...structuredResult({ ok: false, error: serializeError(error) }),
  };
}
