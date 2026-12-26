import { ValidationError } from "../core/errors/index.js";
import { assignCoercedOption, parseBool } from "./coercion.js";
import { fieldLabel, FRAMEWORK_FLAGS, type ToolFields } from "./fields.js";
import { ALL_LIMITS } from "./pagination.js";
import { toolOptions, parseOption, type ToolOptions } from "./options.js";
import { closest } from "./suggest.js";

const NEGATIVE_NUMBER = /^-\d+(?:\.\d+)?$/;
const BOOLEAN_VALUE = /^(?:true|false|0|1)$/i;

export function duplicateArgument(flag: string): ValidationError {
  return new ValidationError({
    subtype: "duplicate_argument",
    message: `Multiple values for ${flag}`,
    hint: "Supply each field once, either by name or by position",
    details: { param: flag },
  });
}

function missingFlagValue(flag: string): ValidationError {
  return new ValidationError({
    subtype: "missing_required",
    message: `Flag ${flag} requires a value`,
    details: { param: flag },
  });
}

function optionValue({ flag, inline, next }: Option): string {
  if (inline !== undefined) return inline;
  if (next === undefined || next.startsWith("--") || next === "-h" || next === "-y") {
    throw missingFlagValue("--" + flag);
  }
  return next;
}

interface Option {
  flag: string;
  inline: string | undefined;
  next: string | undefined;
}

function pageCount(inline: string | undefined): number {
  if (inline === undefined) return ALL_LIMITS.defaultPages;
  if (!/^[1-9]\d*$/.test(inline) || Number(inline) > ALL_LIMITS.maxPages) {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: `Use --all or --all=<pages> with 1 to ${ALL_LIMITS.maxPages} pages`,
    });
  }
  return Number(inline);
}

function writeSwitch({ flag, inline, next }: Option) {
  const word = next?.trim().toLowerCase();
  const spaced =
    inline === undefined &&
    word !== undefined &&
    (BOOLEAN_VALUE.test(word) || word === "off" || word === "no");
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
  return { enabled, spaced };
}

/** Return how many additional tokens the option consumed. */
function applyField(
  toolName: string,
  fields: ToolFields,
  input: Record<string, unknown>,
  option: Option,
): number {
  const { flag, inline, next } = option;
  const { flags, schemaFor } = fields;
  if (!flags.has(flag) && flag.startsWith("no-") && inline === undefined) {
    const positive = flags.get(flag.slice(3));
    if (
      positive &&
      !schemaFor(positive.name).opaqueCursor &&
      schemaFor(positive.name).types.includes("boolean")
    ) {
      if (Object.hasOwn(input, positive.name)) throw duplicateArgument("--" + flag.slice(3));
      input[positive.name] = false;
      return 0;
    }
  }

  const prop = flags.get(flag);
  if (!prop) {
    const suggestion = closest(
      flag,
      [...flags]
        .filter(([, prop]) => prop)
        .map(([name]) => name)
        .concat([...FRAMEWORK_FLAGS]),
    );
    throw new ValidationError({
      subtype: "unknown_argument",
      message: `Unknown flag --${flag} for tool "${toolName}"`,
      hint: suggestion
        ? `Did you mean --${suggestion}?`
        : `Run with --help or describe ${toolName} to inspect valid parameters`,
      details: { param: `--${flag}` },
    });
  }

  const schema = schemaFor(prop.name);
  if (Object.hasOwn(input, prop.name) && !schema.itemAt) {
    throw duplicateArgument(fieldLabel(prop.name, flags));
  }
  const hasValue = next !== undefined && (!next.startsWith("-") || NEGATIVE_NUMBER.test(next));
  if (
    inline === undefined &&
    !schema.opaqueCursor &&
    schema.types.includes("boolean") &&
    (schema.types.length === 1 || !hasValue) &&
    (next === undefined || !BOOLEAN_VALUE.test(next))
  ) {
    input[prop.name] = true;
    return 0;
  }

  const val = optionValue(option);
  assignCoercedOption(input, prop.name, val, schema, `--${flag}`);
  return inline === undefined ? 1 : 0;
}

export function scanToolFlags(toolName: string, fields: ToolFields, argv: readonly string[]) {
  const available = toolOptions(fields);
  const options: ToolOptions = {};
  let dryRun = false;
  let confirmed = false;
  let idempotencyKey: string | undefined;
  let inlineJson: string | undefined;
  let inputFile: string | undefined;
  let help = false;
  let pageLimit: number | undefined;
  const seen = new Set<string>();

  const input: Record<string, unknown> = Object.create(null);
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      for (let j = i + 1; j < argv.length; j++) positionals.push(argv[j]!);
      break;
    }
    if (token === "-h" || token === "--help") {
      help = true;
      continue;
    }
    if (!token.startsWith("--") && token !== "-y") {
      if (token.startsWith("-") && token.length > 1 && !NEGATIVE_NUMBER.test(token)) {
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
    const option = { flag, inline, next };
    const paging = flag === "all" && fields.canPage;
    const key = available.get(flag);
    if (key || FRAMEWORK_FLAGS.has(flag) || paging) {
      if (seen.has(flag)) throw duplicateArgument("--" + flag);
      seen.add(flag);
    }
    if (key) {
      parseOption(options, key, inline, () => {
        const value = optionValue(option);
        if (inline === undefined) i++;
        return value;
      });
    } else if (paging) {
      pageLimit = pageCount(inline);
    } else if (flag === "dry-run" || flag === "yes") {
      const { enabled, spaced } = writeSwitch(option);
      if (spaced) i++;
      if (flag === "yes") confirmed = enabled;
      else dryRun = enabled;
    } else if (flag === "idempotency-key" || flag === "input" || flag === "input-file") {
      const val = optionValue(option);
      if (inline === undefined) i++;
      if (!val && flag !== "input") throw missingFlagValue("--" + flag);
      if (flag === "idempotency-key") idempotencyKey = val;
      else if (flag === "input") inlineJson = val;
      else inputFile = val;
    } else {
      i += applyField(toolName, fields, input, option);
    }
  }
  return {
    input,
    positionals,
    inlineJson,
    inputFile,
    controls: { dryRun, confirmed, idempotencyKey, help, ...options },
    pageLimit,
  };
}
