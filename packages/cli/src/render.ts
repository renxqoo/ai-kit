import { serializeError, type AiKitError } from "@ai-kit/core/errors";
import {
  isPlainRecord,
  type JsonSchema,
  type StructuredData,
  type ToolDescriptor,
  type ToolMeta,
} from "@ai-kit/core/tool";
import { schemaPrimaryType, toKebabCase } from "./argv.js";

/** Always emits compact JSON terminated with `\n`. */
export function renderJsonSuccess(source: string, data: StructuredData, meta?: ToolMeta): string {
  const envelope: Record<string, unknown> = { ok: true, source, data };
  if (meta && Object.keys(meta).length > 0) envelope.meta = meta;
  return `${JSON.stringify(envelope)}\n`;
}

/** Always emits compact JSON error envelope terminated with `\n`. */
export function renderJsonError(error: AiKitError): string {
  return `${JSON.stringify({ ok: false, error: serializeError(error) })}\n`;
}

export function renderHumanError(error: AiKitError): string {
  const lines = [`Error [${error.category}/${error.subtype}]: ${error.message}`];
  if (error.hint) lines.push(`Hint: ${error.hint}`);
  return `${lines.join("\n")}\n`;
}

export function renderHumanData(data: StructuredData): string {
  if (data === null) return "(empty)\n";
  if (Array.isArray(data)) {
    if (data.length === 0) return "(no items)\n";
    if (data.every((item) => isPlainRecord(item))) {
      const rendered = formatTable(data as Record<string, unknown>[]);
      return rendered ? `${rendered}\n` : `${JSON.stringify(data, null, 2)}\n`;
    }
    return `${JSON.stringify(data, null, 2)}\n`;
  }
  return `${JSON.stringify(data, null, 2)}\n`;
}

export function renderAppHelp(
  name: string,
  version: string,
  description: string | undefined,
  options: { hasAuth: boolean; hasMcp: boolean },
): string {
  const lines = [
    `${name} v${version}${description ? ` — ${description}` : ""}`,
    "",
    "Usage:",
    `  ${name} <tool> [flags | --input <json> | --input-file <path>]`,
    `  ${name} <command> [options]`,
    "",
    "Built-in commands:",
    "  tools [query] [--refresh]          List or search available tools for the current account",
    "  describe <tool> [--refresh]        Inspect a tool's full JSON Schema, policy, and examples",
  ];
  if (options.hasAuth) {
    lines.push("  auth login|status|logout|register  Manage OAuth 2.1 authentication");
  }
  if (options.hasMcp) {
    lines.push("  mcp                                Start a local stdio MCP server");
  }
  lines.push(
    "",
    "Global flags:",
    "  --json / --no-json                 Force structured JSON or human-readable output",
    "  -h, --help                         Show help",
    "  -v, --version                      Show version",
  );
  return `${lines.join("\n")}\n`;
}

export function renderToolHelp(binName: string, tool: ToolDescriptor): string {
  const lines = [
    `${binName} ${tool.name.replace(/\./g, " ")}  (${tool.name})`,
    "",
    tool.description || "(no description)",
    "",
    `Policy: ${tool.policy.mode}${
      tool.policy.mode === "write"
        ? ` (confirm=${tool.policy.confirmation ?? "none"}, idempotency=${tool.policy.idempotency ?? "none"}, dryRun=${Boolean(tool.policy.dryRun)})`
        : ""
    }`,
  ];

  const props = isPlainRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {};
  const required = new Set(
    Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required.map(String) : [],
  );
  const entries = Object.entries(props);
  if (entries.length > 0) {
    lines.push("", "Parameters:");
    for (const [key, rawSchema] of entries) {
      const flag = `--${toKebabCase(key)}`;
      const schema: JsonSchema = isPlainRecord(rawSchema) ? rawSchema : {};
      const type = formatSchemaType(schema);
      const req = required.has(key) ? " (required)" : "";
      const desc = typeof schema.description === "string" ? ` — ${schema.description}` : "";
      lines.push(`  ${flag.padEnd(22)} ${type}${req}${desc}`);
    }
  }

  lines.push(
    "",
    "Input & safety flags:",
    "  --input <json>                     Provide complete JSON document input",
    "  --input-file <path>                Read JSON input from a file",
  );
  if (tool.policy.mode === "write") {
    if (tool.policy.dryRun) {
      lines.push("  --dry-run                          Preview without mutating state");
    }
    if (tool.policy.confirmation === "required") {
      lines.push("  --yes, -y                          Confirm high-risk write operation");
    }
    if (tool.policy.idempotency) {
      lines.push("  --idempotency-key <key>            Idempotency key for safe retries");
    }
  }
  if (tool.usageHint) lines.push("", `Hint: ${tool.usageHint}`);
  return `${lines.join("\n")}\n`;
}

function formatSchemaType(schema: JsonSchema): string {
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type)) return schema.type.map(String).join("|");
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    return schemaPrimaryType(schema);
  }
  return "any";
}

function formatTable(rows: Record<string, unknown>[]): string {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].slice(0, 6);
  if (cols.length === 0) return "";
  const widths = cols.map((col) => {
    let max = col.length;
    for (const row of rows) {
      const len = formatCell(row[col]).length;
      if (len > max) max = len;
    }
    return Math.min(40, max);
  });
  const header = cols.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  const divider = widths.map((w) => "-".repeat(w)).join("  ");
  const body = rows.map((row) =>
    cols
      .map((c, i) => {
        const text = formatCell(row[c]);
        return text.length > widths[i]!
          ? `${text.slice(0, widths[i]! - 1)}…`
          : text.padEnd(widths[i]!);
      })
      .join("  "),
  );
  return [header, divider, ...body].join("\n");
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value).replace(/\r?\n/g, " ");
}
