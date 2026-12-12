import { readFileSync, statSync } from "node:fs";
import { ValidationError } from "@ai-kit/core/errors";
import {
  isPlainRecord,
  parseSafeJson,
  type JsonSchema,
  type ToolDescriptor,
} from "@ai-kit/core/tool";

const MAX_INPUT_FILE_BYTES = 1024 * 1024;
const NEGATIVE_NUMBER = /^-\d+(?:\.\d+)?$/;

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

  const properties = isPlainRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {};
  const flagToProp = new Map<string, { name: string; schema: JsonSchema }>();
  for (const [propName, propSchema] of Object.entries(properties)) {
    if (isPlainRecord(propSchema)) {
      flagToProp.set(toKebabCase(propName), { name: propName, schema: propSchema });
      flagToProp.set(propName, { name: propName, schema: propSchema });
    }
  }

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
    if (onlyPositionals || !token.startsWith("--")) {
      if (!onlyPositionals && token === "-y") {
        confirmed = true;
        continue;
      }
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
    const flag = token.slice(2, eq < 0 ? undefined : eq);
    const inline = eq < 0 ? undefined : token.slice(eq + 1);

    if (flag === "dry-run") {
      dryRun = inline === undefined ? true : parseBool(inline, "--dry-run");
      continue;
    }
    if (flag === "yes") {
      confirmed = inline === undefined ? true : parseBool(inline, "--yes");
      continue;
    }
    if (flag === "idempotency-key") {
      const val = inline ?? argv[++i];
      if (!val || (inline === undefined && val.startsWith("--"))) {
        throw missingFlagValue("--idempotency-key");
      }
      idempotencyKey = val;
      continue;
    }
    if (flag === "input") {
      const val = inline ?? argv[++i];
      if (val === undefined || (inline === undefined && val.startsWith("--"))) {
        throw missingFlagValue("--input");
      }
      inlineJson = val;
      continue;
    }
    if (flag === "input-file") {
      const val = inline ?? argv[++i];
      if (!val || (inline === undefined && val.startsWith("--"))) {
        throw missingFlagValue("--input-file");
      }
      inputFile = val;
      continue;
    }

    if (!flagToProp.has(flag) && flag.startsWith("no-") && inline === undefined) {
      const positive = flagToProp.get(flag.slice(3));
      if (positive && schemaPrimaryType(positive.schema) === "boolean") {
        rawOptions[positive.name] = false;
        continue;
      }
    }

    const prop = flagToProp.get(flag);
    if (!prop) {
      throw new ValidationError({
        subtype: "unknown_argument",
        message: `Unknown flag --${flag} for tool "${tool.name}"`,
        hint: `Run with --help or describe ${tool.name} to inspect valid parameters`,
        details: { param: `--${flag}` },
      });
    }

    const kind = schemaPrimaryType(prop.schema);
    if (kind === "boolean") {
      rawOptions[prop.name] = inline === undefined ? true : parseBool(inline, `--${flag}`);
      continue;
    }

    const val = inline ?? argv[++i];
    if (val === undefined || (inline === undefined && val.startsWith("--"))) {
      throw missingFlagValue(`--${flag}`);
    }
    assignCoercedOption(rawOptions, prop.name, val, prop.schema, `--${flag}`);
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
    return { input: parsed, dryRun, confirmed, idempotencyKey, help: false };
  }

  const posFields = tool.positionalArgs ?? [];
  if (positionals.length > posFields.length) {
    throw new ValidationError({
      subtype: "unexpected_positional",
      message: `Unexpected positional argument(s): ${positionals.slice(posFields.length).join(" ")}`,
    });
  }
  for (let i = 0; i < positionals.length; i++) {
    const fieldName = posFields[i]!;
    const propSchema = isPlainRecord(properties[fieldName]) ? properties[fieldName] : {};
    assignCoercedOption(rawOptions, fieldName, positionals[i]!, propSchema, fieldName);
  }

  return { input: rawOptions, dryRun, confirmed, idempotencyKey, help: false };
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
  schema: JsonSchema,
  label: string,
): void {
  const kind = schemaPrimaryType(schema);
  if (kind === "array") {
    const itemSchema = isPlainRecord(schema.items) ? schema.items : {};
    const list = (target[name] as unknown[] | undefined) ?? [];
    list.push(coerceScalar(raw, schemaPrimaryType(itemSchema), label));
    target[name] = list;
    return;
  }
  target[name] = coerceScalar(raw, kind, label);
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
    return parseSafeJson(raw);
  }
  return raw;
}

export function schemaPrimaryType(schema: JsonSchema): string {
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.find((t) => t !== "null");
    if (typeof nonNull === "string") return nonNull;
  }
  const union = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (union) {
    for (const item of union) {
      if (isPlainRecord(item) && item.type !== "null") return schemaPrimaryType(item);
    }
  }
  return "string";
}

function parseBool(value: string, label: string): boolean {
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
