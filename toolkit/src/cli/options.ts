import { ValidationError } from "../core/errors/index.js";
import type { ToolFields } from "./fields.js";

export interface ToolOptions {
  format?: "json" | "table" | "csv" | "yaml";
  fields?: string[];
  concurrency?: number;
  verbose?: boolean;
  interactive?: boolean;
  examples?: boolean;
  batch?: boolean;
}

export const optionHelp = {
  format: "<json|table|csv|yaml>  Export data without the result envelope",
  fields: "<id,name>  Select output columns in order",
  concurrency: "<n>  Batch workers (default 8, maximum 64)",
  verbose: "Log HTTP method, origin, status and duration to stderr",
  interactive: "Prompt for missing required fields in a terminal",
  examples: "Show examples without invoking the tool",
  batch: "Require an array of input objects",
} as const;

/** Business flags (including aliases) have priority, even over cli- prefixed names. */
export function toolOptions({ flags }: ToolFields) {
  const options = new Map<string, keyof ToolOptions>();
  for (const key of Object.keys(optionHelp) as (keyof ToolOptions)[]) {
    let flag: string = key;
    while (flags.has(flag)) flag = "cli-" + flag;
    options.set(flag, key);
  }
  return options;
}

export function invalidOption(message: string): never {
  throw new ValidationError({ subtype: "invalid_argument", message });
}

export function parseOption(
  options: ToolOptions,
  key: keyof ToolOptions,
  inline: string | undefined,
  read: () => string,
) {
  switch (key) {
    case "format": {
      const format = read();
      if (format !== "table" && format !== "json" && format !== "csv" && format !== "yaml")
        invalidOption("Expected --format json, table, csv or yaml");
      options.format = format;
      break;
    }
    case "fields": {
      const fields = read()
        .split(",")
        .map((value) => value.trim());
      if (
        fields.some((key) => !key) ||
        new Set(fields).size !== fields.length ||
        fields.length > 128
      )
        invalidOption("Supply up to 128 distinct comma-separated field names");
      options.fields = fields;
      break;
    }
    case "concurrency": {
      const raw = read();
      if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 64)
        invalidOption("Expected --concurrency from 1 to 64");
      options.concurrency = Number(raw);
      break;
    }
    default:
      if (inline !== undefined) invalidOption("--" + key + " does not take a value");
      options[key] = true;
  }
}
