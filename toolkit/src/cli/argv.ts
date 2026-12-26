import { ValidationError } from "../core/errors/index.js";
import type { ToolDescriptor } from "../core/tool/contract-entry.js";
import { assignCoercedOption } from "./coercion.js";
import { fieldLabel, toolFields, type ToolFields } from "./fields.js";
import { duplicateArgument, scanToolFlags } from "./flags.js";
import { invalidOption, type ToolOptions } from "./options.js";
import { readInputDocument } from "./input.js";

const BUILT_INS = new Set(["auth", "tools", "describe", "mcp", "completion"]);

export interface GlobalFlags {
  format?: "json" | "human";
  help: boolean;
  version: boolean;
  rest: string[];
}

export interface ParsedToolInvocation extends ToolOptions {
  items?: Record<string, unknown>[];
  input: Record<string, unknown>;
  dryRun: boolean;
  confirmed: boolean;
  idempotencyKey?: string;
  help: boolean;
  /** Present only for an explicit, bounded --all request. */
  pageLimit?: number;
}

/** Extract global framework flags (`--json`, `--no-json`, leading `-h`/`--help`/`-v`/`--version`). */
export function parseGlobalFlags(argv: readonly string[]): GlobalFlags {
  let format: "json" | "human" | undefined;
  let help = false;
  let version = false;
  const rest: string[] = [];
  let commandStarted = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (token === "--json") {
      format = "json";
      continue;
    }
    if (token === "--no-json") {
      format = "human";
      continue;
    }
    if (!commandStarted && (token === "-h" || token === "--help")) {
      help = true;
      continue;
    }
    if (!commandStarted && (token === "-v" || token === "--version")) {
      version = true;
      continue;
    }
    rest.push(token);
    if (!token.startsWith("-")) commandStarted = true;
  }

  return { format, help, version, rest };
}

/** Show a spelling that the CLI can actually route, even for a built-in name. */
export function toolCommand(name: string): string {
  if (BUILT_INS.has(name)) return "--tool " + name;
  return BUILT_INS.has(name.split(".", 1)[0]!) ? name : name.replaceAll(".", " ");
}

/**
 * Match a tool route of arbitrary depth:
 * - Explicit dot syntax (`orders.items.list`) matches directly when first token contains `.`.
 * - Otherwise keep the longest matching space-separated prefix.
 */
export function matchToolRoute(
  tokens: readonly string[],
  tools: readonly ToolDescriptor[],
): { tool: ToolDescriptor; remaining: string[] } | null {
  if (tokens.length === 0) return null;
  const byName = new Map<string, ToolDescriptor>();
  let longest = 0;
  for (const tool of tools) {
    byName.set(tool.name, tool);
    longest = Math.max(longest, tool.name.length);
  }

  const first = tokens[0]!;
  if (first === "--tool") {
    const exact = byName.get(tokens[1] ?? "");
    return exact ? { tool: exact, remaining: tokens.slice(2) } : null;
  }
  if (!first.startsWith("-") && first.includes(".")) {
    const direct = byName.get(first);
    if (direct) return { tool: direct, remaining: tokens.slice(1) };
  }

  // Stop before long positional tails. Slice the arguments only once, after
  // resolving overlapping routes such as orders and orders.items.list.
  let candidate = "";
  let tool: ToolDescriptor | undefined;
  let consumed = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.startsWith("-") || candidate.length + (index ? 1 : 0) + token.length > longest) break;
    candidate = index ? candidate + "." + token : token;
    const found = byName.get(candidate);
    if (found) {
      tool = found;
      consumed = index + 1;
    }
  }
  return tool ? { tool, remaining: tokens.slice(consumed) } : null;
}

/** Parse tool-specific flags, positional args, WritePolicy flags, or complete JSON document input. */
export async function parseToolArguments(
  tool: ToolDescriptor,
  argv: readonly string[],
  readStdin?: (signal?: AbortSignal) => Promise<string>,
  stdinIsTTY = true,
  signal?: AbortSignal,
  reserved?: readonly string[],
): Promise<ParsedToolInvocation> {
  const fields = toolFields(tool, reserved);
  const { input, positionals, inlineJson, inputFile, controls, pageLimit } = scanToolFlags(
    tool.name,
    fields,
    argv,
  );
  if (controls.help || controls.examples) return { input: {}, ...controls };

  const hasArgs = positionals.length > 0 || Object.keys(input).length > 0;
  let document: Awaited<ReturnType<typeof readInputDocument>>;
  if (controls.interactive && (!stdinIsTTY || inputFile !== undefined || inlineJson !== undefined))
    invalidOption("--interactive requires a terminal and cannot be combined with a JSON document");
  if (hasArgs) {
    if (inlineJson !== undefined || inputFile !== undefined)
      throw new ValidationError({
        subtype: "conflicting_input",
        message: "JSON document input cannot be mixed with business flags or positional args",
      });
    // Bind positional fields against the same descriptor as the named flags before any await.
    assignPositionals(input, positionals, tool.positionalArgs ?? [], fields);
  } else {
    document = await readInputDocument(
      inlineJson,
      inputFile,
      stdinIsTTY ? undefined : readStdin,
      signal,
    );
  }
  if (Array.isArray(document)) {
    if (controls.idempotencyKey || pageLimit)
      invalidOption("Batch requests cannot share --idempotency-key or use --all");
    return { input, items: document, ...controls, batch: true };
  }
  if (controls.batch || controls.concurrency)
    invalidOption("--batch and --concurrency require a JSON array");
  return { input: document ?? input, ...controls, ...(pageLimit ? { pageLimit } : {}) };
}

function assignPositionals(
  input: Record<string, unknown>,
  positionals: readonly string[],
  posFields: readonly string[],
  fields: ToolFields,
): void {
  if (positionals.length > posFields.length) {
    throw new ValidationError({
      subtype: "unexpected_positional",
      message: `Expected at most ${posFields.length} positional argument(s), received ${positionals.length}`,
    });
  }
  for (let i = 0; i < positionals.length; i++) {
    const fieldName = posFields[i]!;
    if (Object.hasOwn(input, fieldName))
      throw duplicateArgument(fieldLabel(fieldName, fields.flags));
    assignCoercedOption(input, fieldName, positionals[i]!, fields.schemaFor(fieldName), fieldName);
  }
}

export function assertNoExtraArgs(rest: readonly string[], cmdLabel: string): void {
  if (rest.length > 0) {
    throw new ValidationError({
      subtype: "unexpected_argument",
      message: `Unexpected argument "${rest[0]}" for "${cmdLabel}"`,
    });
  }
}
