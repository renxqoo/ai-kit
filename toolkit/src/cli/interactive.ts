import { createInterface } from "node:readline/promises";
import { makeCancelledError, waitWithSignal } from "../core/store/concurrency.js";
import type { ToolDescriptor } from "../core/tool/contract-entry.js";
import { assignCoercedOption } from "./coercion.js";
import { fieldLabel, toolFields } from "./fields.js";
import { invalidOption } from "./options.js";
import type { CliIo } from "./types.js";

export async function promptForInput(
  tool: ToolDescriptor,
  input: Record<string, unknown>,
  io: CliIo,
  signal?: AbortSignal,
) {
  const { flags, required, schemaFor } = toolFields(tool);
  const missing = [...required].filter((key) => !Object.hasOwn(input, key));
  if (!missing.length) return;
  if (!io.prompt && io.stderr !== process.stderr)
    invalidOption("Interactive input requires a prompt handler");
  const terminal = io.prompt
    ? undefined
    : createInterface({ input: process.stdin, output: process.stderr });
  const closed = new AbortController();
  const cancel = () => closed.abort();
  terminal?.on("SIGINT", cancel).on("close", cancel);
  const stop = signal ? AbortSignal.any([signal, closed.signal]) : closed.signal;
  try {
    for (const key of missing) {
      if (stop.aborted) throw makeCancelledError("Prompt cancelled");
      const label = fieldLabel(key, flags);
      const value = await waitWithSignal(
        io.prompt ? io.prompt(label, stop) : terminal!.question(label + " > ", { signal: stop }),
        stop,
        "Prompt cancelled",
      );
      assignCoercedOption(input, key, value, schemaFor(key), label);
    }
  } finally {
    terminal?.close();
  }
}
