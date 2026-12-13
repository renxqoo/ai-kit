import { readFileSync, statSync } from "node:fs";
import { ValidationError } from "../core/errors/index.js";
import {
  isPlainRecord,
  matchesJsonSchema,
  parseSafeJson,
  schemasAtValue,
  type JsonSchema,
  type ToolDescriptor,
} from "../core/tool/contract-entry.js";
import { closest } from "./suggest.js";

const MAX_INPUT_FILE_BYTES = 1024 * 1024;
const NEGATIVE_NUMBER = /^-\d+(?:\.\d+)?$/;
const BUILT_INS = new Set(["auth", "tools", "describe", "mcp"]);
const FRAMEWORK_FLAGS = new Set([
  "help",
  "json",
  "no-json",
  "input",
  "input-file",
  "dry-run",
  "yes",
  "idempotency-key",
]);

export interface GlobalFlags {
  format?: "json" | "human";
  help: boolean;
  version: boolean;
  rest: string[];
}

export interface ParsedToolInvocation {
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
 * - Otherwise longest-prefix space syntax (`orders items list`) is tried BEFORE shorter prefixes
 *   so `orders` never shadows `orders.list`.
 */
export function matchToolRoute(
  tokens: readonly string[],
  tools: readonly ToolDescriptor[],
): { tool: ToolDescriptor; remaining: string[] } | null {
  if (tokens.length === 0) return null;
  const byName = new Map(tools.map((t) => [t.name, t]));

  const first = tokens[0]!;
  if (first === "--tool") {
    const exact = byName.get(tokens[1] ?? "");
    return exact ? { tool: exact, remaining: tokens.slice(2) } : null;
  }
  if (!first.startsWith("-") && first.includes(".")) {
    const direct = byName.get(first);
    if (direct) return { tool: direct, remaining: tokens.slice(1) };
  }

  let maxDepth = 0;
  for (const token of tokens) {
    if (token.startsWith("-")) break;
    maxDepth++;
  }
  for (let depth = maxDepth; depth >= 1; depth--) {
    const candidate = tokens.slice(0, depth).join(".");
    const found = byName.get(candidate);
    if (found) return { tool: found, remaining: tokens.slice(depth) };
  }
  return null;
}

/** Only unconditional declarations can make a flag required across all variants. */
export function toolFields(tool: ToolDescriptor) {
  const root = tool.inputSchema;
  const properties: Record<string, unknown> = Object.create(null);
  const required = new Set<string>();
  for (const node of schemasAtValue(root, root, false)) {
    if (Array.isArray(node.required)) {
      for (const name of node.required) if (typeof name === "string") required.add(name);
    }
    if (!isPlainRecord(node.properties)) continue;
    for (const [name, schema] of Object.entries(node.properties)) {
      properties[name] = Object.hasOwn(properties, name)
        ? { allOf: [properties[name], schema] }
        : schema;
    }
  }
  const flags = toolFlagBindings(properties);
  const cursor = properties.nextToken;
  const canPage =
    tool.policy.mode === "read" &&
    !Object.hasOwn(properties, "all") &&
    !flags.has("all") &&
    isPlainRecord(cursor) &&
    inspectFlagSchema(cursor, root).types.includes("string");
  return { properties, required, flags, canPage };
}

/** Exact property names win. A generated alias must identify just one field, in any schema order. */
function toolFlagBindings(properties: Record<string, unknown>) {
  const flags = new Map<string, { name: string; schema: JsonSchema } | null>();
  for (const [name, schema] of Object.entries(properties)) {
    if (!isPlainRecord(schema) || !name || name.includes("=") || FRAMEWORK_FLAGS.has(name))
      continue;
    const field = { name, schema };
    flags.set(name, field);
    const alias = toKebabCase(name);
    if (!FRAMEWORK_FLAGS.has(alias) && !Object.hasOwn(properties, alias)) {
      // Keep an ambiguous alias reserved so it cannot be mistaken for a negated boolean.
      flags.set(alias, flags.has(alias) ? null : field);
    }
  }
  return flags;
}

export function fieldLabel(key: string, flags: ReturnType<typeof toolFlagBindings>): string {
  const alias = toKebabCase(key);
  if (flags.get(alias)?.name === key) return "--" + alias;
  return flags.get(key)?.name === key ? "--" + key : key + " (via --input)";
}

export function duplicateArgument(flag: string): ValidationError {
  return new ValidationError({
    subtype: "duplicate_argument",
    message: `Multiple values for ${flag}`,
    hint: "Supply each field once, either by name or by position",
    details: { param: flag },
  });
}

const BOOLEAN_VALUE = /^(?:true|false|0|1)$/i;

function optionValue(flag: string, inline: string | undefined, next: string | undefined): string {
  if (inline !== undefined) return inline;
  if (next === undefined || next.startsWith("--") || next === "-h" || next === "-y") {
    throw missingFlagValue("--" + flag);
  }
  return next;
}

/** Parse tool-specific flags, positional args, WritePolicy flags, or complete JSON document input. */
export async function parseToolArguments(
  tool: ToolDescriptor,
  argv: readonly string[],
  readStdin?: () => Promise<string>,
  stdinIsTTY = true,
): Promise<ParsedToolInvocation> {
  let dryRun = false;
  let confirmed = false;
  let idempotencyKey: string | undefined;
  let inlineJson: string | undefined;
  let inputFile: string | undefined;
  let help = false;
  let pageLimit: number | undefined;
  const controls = new Set<string>();

  const { properties, flags: flagToProp, canPage } = toolFields(tool);

  const rawOptions: Record<string, unknown> = Object.create(null);
  const positionals: string[] = [];
  let onlyPositionals = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!onlyPositionals && token === "--") {
      onlyPositionals = true;
      continue;
    }
    if (!onlyPositionals && (token === "-h" || token === "--help")) {
      help = true;
      continue;
    }
    if (onlyPositionals || (!token.startsWith("--") && token !== "-y")) {
      if (
        !onlyPositionals &&
        token.startsWith("-") &&
        token.length > 1 &&
        !NEGATIVE_NUMBER.test(token)
      ) {
        throw new ValidationError({
          subtype: "unknown_argument",
          message: `Unknown short flag ${token}`,
          hint: `Use long flags or pass "--" before values starting with "-"`,
          details: { param: token },
        });
      }
      positionals.push(token);
      continue;
    }

    const eq = token.indexOf("=");
    const flag = token === "-y" ? "yes" : token.slice(2, eq < 0 ? undefined : eq);
    const inline = eq < 0 ? undefined : token.slice(eq + 1);
    const next = argv[i + 1];
    const paging = flag === "all" && canPage;
    if (FRAMEWORK_FLAGS.has(flag) || paging) {
      if (controls.has(flag)) throw duplicateArgument("--" + flag);
      controls.add(flag);
    }
    if (paging) {
      if (inline !== undefined && (!/^[1-9]\d*$/.test(inline) || Number(inline) > 100)) {
        throw new ValidationError({
          subtype: "invalid_argument",
          message: "Use --all or --all=<pages> with 1 to 100 pages",
        });
      }
      pageLimit = inline === undefined ? 50 : Number(inline);
      continue;
    }
    if (flag === "dry-run" || flag === "yes") {
      const word = next?.trim().toLowerCase();
      const spaced =
        inline === undefined &&
        word !== undefined &&
        (BOOLEAN_VALUE.test(word) || word === "off" || word === "no");
      if (spaced) i++;
      const value = spaced ? word : inline;
      // Never turn a formerly bare preview into a real write by consuming a positional.
      if (spaced && flag === "dry-run" && value !== "true" && value !== "1") {
        throw new ValidationError({
          subtype: "invalid_boolean",
          message:
            "Ambiguous --dry-run value. Use --dry-run -- <value> to preview a literal argument or omit --dry-run to execute.",
        });
      }
      const enabled = value === undefined || parseBool(value, "--" + flag);
      if (flag === "yes") confirmed = enabled;
      else dryRun = enabled;
      continue;
    }
    if (flag === "idempotency-key" || flag === "input" || flag === "input-file") {
      const val = optionValue(flag, inline, next);
      if (inline === undefined) i++;
      if (!val && flag !== "input") throw missingFlagValue("--" + flag);
      if (flag === "idempotency-key") idempotencyKey = val;
      else if (flag === "input") inlineJson = val;
      else inputFile = val;
      continue;
    }

    if (!flagToProp.has(flag) && flag.startsWith("no-") && inline === undefined) {
      const positive = flagToProp.get(flag.slice(3));
      if (
        positive &&
        inspectFlagSchema(positive.schema, tool.inputSchema).types.includes("boolean")
      ) {
        if (Object.hasOwn(rawOptions, positive.name)) throw duplicateArgument("--" + flag.slice(3));
        rawOptions[positive.name] = false;
        continue;
      }
    }

    const prop = flagToProp.get(flag);
    if (!prop) {
      const suggestion = closest(
        flag,
        [...flagToProp]
          .filter(([, prop]) => prop)
          .map(([name]) => name)
          .concat([...FRAMEWORK_FLAGS]),
      );
      throw new ValidationError({
        subtype: "unknown_argument",
        message: `Unknown flag --${flag} for tool "${tool.name}"`,
        hint: suggestion
          ? `Did you mean --${suggestion}?`
          : `Run with --help or describe ${tool.name} to inspect valid parameters`,
        details: { param: `--${flag}` },
      });
    }

    const schema = inspectFlagSchema(prop.schema, tool.inputSchema);
    if (
      Object.hasOwn(rawOptions, prop.name) &&
      !(schema.types.length === 1 && schema.types[0] === "array")
    ) {
      throw duplicateArgument(fieldLabel(prop.name, flagToProp));
    }
    const hasValue = next !== undefined && (!next.startsWith("-") || NEGATIVE_NUMBER.test(next));
    if (
      inline === undefined &&
      schema.types.includes("boolean") &&
      (schema.types.length === 1 || !hasValue)
    ) {
      rawOptions[prop.name] =
        next !== undefined && BOOLEAN_VALUE.test(next)
          ? parseBool(argv[++i]!.toLowerCase(), "--" + flag)
          : true;
      continue;
    }

    const val = optionValue(flag, inline, next);
    if (inline === undefined) i++;
    assignCoercedOption(rawOptions, prop.name, val, schema, `--${flag}`);
  }

  if (help) {
    return { input: {}, dryRun, confirmed, idempotencyKey, help: true };
  }

  if (inlineJson !== undefined && inputFile !== undefined) {
    throw new ValidationError({
      subtype: "conflicting_input",
      message: "--input and --input-file are mutually exclusive",
    });
  }

  const hasBusinessFlags = Object.keys(rawOptions).length > 0 || positionals.length > 0;
  let jsonSource: string | undefined;
  if (inlineJson !== undefined) {
    jsonSource = inlineJson;
  } else if (inputFile !== undefined) {
    jsonSource = readBoundedInputFile(inputFile);
  } else if (!hasBusinessFlags && !stdinIsTTY && readStdin) {
    const piped = (await readStdin()).trim();
    if (piped) jsonSource = piped;
  }

  const controlsParsed = {
    dryRun,
    confirmed,
    idempotencyKey,
    help: false,
    ...(pageLimit ? { pageLimit } : {}),
  };
  if (jsonSource !== undefined) {
    if (hasBusinessFlags) {
      throw new ValidationError({
        subtype: "conflicting_input",
        message: "JSON document input cannot be mixed with business flags or positional args",
      });
    }
    const parsed = parseSafeJson(jsonSource);
    if (!isPlainRecord(parsed)) {
      throw new ValidationError({
        subtype: "invalid_json",
        message: "Tool JSON input must be a JSON object",
      });
    }
    return { input: parsed, ...controlsParsed };
  }

  const posFields = tool.positionalArgs ?? [];
  if (positionals.length > posFields.length) {
    throw new ValidationError({
      subtype: "unexpected_positional",
      message: `Expected at most ${posFields.length} positional argument(s), received ${positionals.length}`,
    });
  }
  for (let i = 0; i < positionals.length; i++) {
    const fieldName = posFields[i]!;
    if (Object.hasOwn(rawOptions, fieldName))
      throw duplicateArgument(fieldLabel(fieldName, flagToProp));
    const propSchema = isPlainRecord(properties[fieldName]) ? properties[fieldName] : {};
    assignCoercedOption(
      rawOptions,
      fieldName,
      positionals[i]!,
      inspectFlagSchema(propSchema, tool.inputSchema),
      fieldName,
    );
  }

  return { input: rawOptions, ...controlsParsed };
}

function readBoundedInputFile(path: string): string {
  try {
    const st = statSync(path);
    if (!st.isFile()) {
      throw new ValidationError({
        subtype: "invalid_input_file",
        message: `--input-file "${path}" is not a regular file`,
        details: { param: "--input-file" },
      });
    }
    if (st.size > MAX_INPUT_FILE_BYTES) {
      throw new ValidationError({
        subtype: "payload_too_large",
        message: `--input-file "${path}" exceeds ${MAX_INPUT_FILE_BYTES} bytes`,
        details: { param: "--input-file" },
      });
    }
    return readFileSync(path, "utf8");
  } catch (cause) {
    if (cause instanceof ValidationError) throw cause;
    throw new ValidationError({
      subtype: "invalid_input_file",
      message: `Failed to read --input-file "${path}"`,
      details: { param: "--input-file" },
      cause,
    });
  }
}

function assignCoercedOption(
  target: Record<string, unknown>,
  name: string,
  raw: string,
  schema: FlagSchema,
  label: string,
): void {
  if (schema.types.length === 1 && schema.types[0] === "array") {
    const list = (target[name] as unknown[] | undefined) ?? [];
    const anyOf = schema.arrays.map(({ prefixItems, items }) =>
      Array.isArray(prefixItems) && list.length < prefixItems.length
        ? prefixItems[list.length]
        : items,
    );
    const items = inspectFlagSchema({ anyOf }, schema.root);
    list.push(coerceForSchema(raw, items, label));
    target[name] = list;
    return;
  }
  target[name] = coerceForSchema(raw, schema, label);
}

function coerceForSchema(raw: string, { types, root, schema }: FlagSchema, label: string): unknown {
  const allowsString = types.includes("string");
  // A valid string ID must not lose leading zeros or integer precision.
  if (allowsString && types.length > 1 && /^[+-]?\d+$/.test(raw)) {
    const num = Number(raw);
    if (
      (!Number.isSafeInteger(num) || String(num) !== raw) &&
      matchesJsonSchema(root, schema, raw)
    ) {
      return raw;
    }
  }
  let firstError: unknown;
  let firstValue: unknown;
  for (const kind of types) {
    if (kind === "string") continue;
    let value: unknown;
    try {
      value = coerceScalar(raw, kind, label);
    } catch (err) {
      firstError ??= err;
      continue;
    }
    if (types.length === 1 || matchesJsonSchema(root, schema, value)) return value;
    firstValue ??= value;
  }
  if (types.length === 0 || allowsString) return raw;
  // Leave final constraint diagnostics to the runtime for syntactically valid input.
  if (firstValue !== undefined) return firstValue;
  throw firstError;
}

function coerceScalar(raw: string, kind: string, label: string): unknown {
  if (kind === "boolean") return parseBool(raw, label);
  if (kind === "number" || kind === "integer") {
    if (raw.trim() === "") {
      throw new ValidationError({
        subtype: "invalid_number",
        message: `${label} must be a valid number`,
        details: { param: label },
      });
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || (kind === "integer" && !Number.isInteger(num))) {
      throw new ValidationError({
        subtype: "invalid_number",
        message: `${label} must be a valid ${kind}`,
        details: { param: label },
      });
    }
    return num;
  }
  if (kind === "object") {
    const parsed = parseSafeJson(raw);
    if (!isPlainRecord(parsed)) {
      throw new ValidationError({
        subtype: "invalid_json",
        message: `${label} must be a JSON object`,
        details: { param: label },
      });
    }
    return parsed;
  }
  if (kind === "array") {
    const parsed = parseSafeJson(raw);
    if (!Array.isArray(parsed)) {
      throw new ValidationError({
        subtype: "invalid_json",
        message: `${label} must be a JSON array`,
        details: { param: label },
      });
    }
    return parsed;
  }
  return raw;
}

interface FlagSchema {
  root: JsonSchema;
  schema: JsonSchema;
  types: string[];
  arrays: JsonSchema[];
  nullable: boolean;
}

/** Keep flag parsing and help on the same union branches, including nested array item schemas. */
export function inspectFlagSchema(schema: JsonSchema, root: JsonSchema): FlagSchema {
  const types = new Set<string>();
  const arrays: JsonSchema[] = [];
  for (const node of schemasAtValue(root, schema)) {
    for (const type of Array.isArray(node.type) ? node.type : [node.type]) {
      if (typeof type === "string") types.add(type);
    }
    if (node.type === undefined) {
      const literals = Object.hasOwn(node, "const") ? [node.const] : node.enum;
      if (Array.isArray(literals)) {
        for (const value of literals) {
          if (value === null) types.add("null");
          else if (typeof value !== "object") types.add(typeof value);
        }
      }
    }
    if (Array.isArray(node.prefixItems) || node.items !== undefined) arrays.push(node);
  }
  const nullable = types.delete("null");
  return { root, schema, types: [...types], arrays, nullable };
}

export function parseBool(value: string, label: string): boolean {
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new ValidationError({
    subtype: "invalid_boolean",
    message: `${label} must be true, false, 1, or 0`,
    details: { param: label },
  });
}

function missingFlagValue(flag: string): ValidationError {
  return new ValidationError({
    subtype: "missing_required",
    message: `Flag ${flag} requires a value`,
    details: { param: flag },
  });
}

export function toKebabCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/_/g, "-")
    .toLowerCase();
}

export function assertNoExtraArgs(rest: readonly string[], cmdLabel: string): void {
  if (rest.length > 0) {
    throw new ValidationError({
      subtype: "unexpected_argument",
      message: `Unexpected argument "${rest[0]}" for "${cmdLabel}"`,
    });
  }
}
