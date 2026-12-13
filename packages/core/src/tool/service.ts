import { InternalError } from "../errors/index.js";
import { assertValidToolName } from "./contract.js";
import type { ExecutionLimit } from "./deadline.js";
import { localDescriptor, type LocalToolFields } from "./local.js";
import type {
  JsonSchema,
  RegisteredLocalTool,
  ToolExecutionContext,
  ToolOutput,
  ToolPolicy,
} from "./types.js";
import { isPlainRecord } from "./validate.js";

/** Public name, object input and explicit policy for one selected operation. */
export interface ServiceOperation extends LocalToolFields {
  inputSchema: JsonSchema;
  policy: ToolPolicy;
  positionalArgs?: readonly string[];
}

export interface DefineServiceOptions<Operation extends ServiceOperation = ServiceOperation> {
  /** Prefix the public names while keeping provider identifiers unchanged. */
  namespace?: string;
  operations: readonly Operation[];
  /** Resolve a deadline using the selected operation and validated input. */
  executionLimit?: (operation: Operation, input: Record<string, unknown>) => ExecutionLimit;
  invoke: (
    operation: Operation,
    input: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<ToolOutput> | ToolOutput;
}

/** Bind an explicit list of JSON Schema operations to any SDK, RPC client or local function. */
export function defineService<const Operation extends ServiceOperation>(
  options: DefineServiceOptions<Operation>,
): RegisteredLocalTool[] {
  const { namespace, operations } = options;
  const invoke = options.invoke.bind(options);
  const limit = options.executionLimit?.bind(options);
  if (namespace !== undefined) assertValidToolName(namespace);
  return operations.map((operation) => {
    const localName = operation?.name;
    assertValidToolName(localName);
    const { inputSchema, policy } = operation;
    const name = namespace === undefined ? localName : namespace + "." + localName;
    if (
      !isPlainRecord(inputSchema) ||
      (inputSchema.type !== undefined && inputSchema.type !== "object")
    ) {
      throw new InternalError({
        subtype: "invalid_schema",
        message: `Service operation "${name}" requires a JSON object schema`,
      });
    }
    if (policy?.mode !== "read" && policy?.mode !== "write") {
      throw new InternalError({
        subtype: "invalid_policy",
        message: `Service operation "${name}" requires an explicit read or write policy`,
      });
    }
    return {
      descriptor: localDescriptor(operation, {
        name,
        openWorld: operation.openWorld ?? true,
        inputSchema,
        policy,
      }),
      executionLimit: limit ? (input) => limit(operation, input) : undefined,
      run: (ctx, input) => invoke(operation, input, ctx),
    };
  });
}
