import { serializeError, type AiKitError } from "@ai-kit/core/errors";
import {
  isPlainRecord,
  type JsonSchema,
  type StructuredData,
  type ToolDescriptor,
  type ToolMeta,
} from "@ai-kit/core/tool-contract";
import {
  inspectFlagSchema,
  toKebabCase,
  toolCommand,
  toolFields,
  toolFlagBindings,
} from "./argv.js";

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

export interface AppHelpOptions {
  hasAuth: boolean;
  hasMcp: boolean;
  tools?: readonly ToolDescriptor[];
  toolsStatus?: "loaded" | "unauthenticated" | "unavailable";
  maxHelpTools?: number;
}

export function renderAppHelp(
  name: string,
  version: string,
  description: string | undefined,
  options: AppHelpOptions,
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

  const tools = options.tools ?? [];
  const rawMax = options.maxHelpTools;
  const maxTools =
    typeof rawMax === "number" && Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : 30;
  if (tools.length > 0) {
    lines.push("", `Tools (${tools.length}):`);
    for (const tool of tools.slice(0, maxTools)) {
      lines.push(formatToolSummaryLine(tool));
    }
    if (tools.length > maxTools) {
      lines.push(
        `  ... and ${tools.length - maxTools} more. Run \`${name} tools [query]\` to search all tools.`,
      );
    }
  }

  if (options.toolsStatus === "unauthenticated") {
    const note = options.hasAuth
      ? `(not logged in — run \`${name} auth login\` to load ${tools.length > 0 ? "remote" : "available"} tools)`
      : `(not authenticated — configure credentials to load ${tools.length > 0 ? "remote" : "available"} tools)`;
    if (tools.length > 0) {
      lines.push(`  ${note}`);
    } else {
      lines.push("", "Tools:", `  ${note}`);
    }
  } else if (options.toolsStatus === "unavailable") {
    const note = `(could not fetch remote catalog — run \`${name} tools\` to retry)`;
    if (tools.length > 0) {
      lines.push(`  ${note}`);
    } else {
      lines.push("", "Tools:", `  ${note}`);
    }
  }

  lines.push(
    "",
    "Global flags:",
    "  --tool <name>                      Invoke an exact tool name, including built-in names",
    "  --json / --no-json                 Force structured JSON or human-readable output",
    "  -h, --help                         Show help",
    "  -v, --version                      Show version",
  );
  if (tools.length > 0) {
    lines.push(
      "",
      `Run \`${name} <tool> --help\` for parameters, or \`${name} <group> --help\` for group commands.`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function renderGroupHelp(
  binName: string,
  prefixTokens: readonly string[],
  tools: readonly ToolDescriptor[],
): string {
  const prefixLabel = prefixTokens.join(" ");
  const prefixDot = prefixTokens.join(".");
  const allNestedUnderPrefix =
    tools.length > 0 && tools.every((t) => t.name.startsWith(`${prefixDot}.`));
  const usageLine = allNestedUnderPrefix
    ? `  ${binName} ${prefixLabel} <subcommand> [flags | --input <json>]`
    : `  ${binName} <tool> [flags | --input <json>]`;
  const lines = [
    `${binName} ${prefixLabel}`,
    "",
    "Usage:",
    usageLine,
    "",
    `Commands (${tools.length}):`,
    ...tools.map((tool) => formatToolSummaryLine(tool)),
    "",
    `Run \`${binName} <tool> --help\` for full parameter details.`,
  ];
  return `${lines.join("\n")}\n`;
}

function formatToolSummaryLine(tool: ToolDescriptor): string {
  const cmd = toolCommand(tool.name);
  const tag = tool.policy.mode === "write" ? " [write]" : "";
  const label = `${cmd}${tag}`;
  const desc = tool.description || "(no description)";
  return `  ${label.padEnd(34)} ${desc}`;
}

export function renderToolHelp(binName: string, tool: ToolDescriptor): string {
  const lines = [
    `${binName} ${toolCommand(tool.name)}  (${tool.name})`,
    "",
    tool.description || "(no description)",
    "",
    `Policy: ${tool.policy.mode}${
      tool.policy.mode === "write"
        ? ` (confirm=${tool.policy.confirmation ?? "none"}, idempotency=${tool.policy.idempotency ?? "none"}, dryRun=${Boolean(tool.policy.dryRun)})`
        : ""
    }`,
  ];

  if (tool.positionalArgs?.length) {
    lines.push("", `Positional arguments: ${tool.positionalArgs.map((p) => `<${p}>`).join(" ")}`);
  }

  const { properties: props, required } = toolFields(tool.inputSchema);
  const entries = Object.entries(props);
  if (entries.length > 0) {
    lines.push("", "Parameters:");
    const flags = toolFlagBindings(props);
    for (const [key, rawSchema] of entries) {
      const alias = toKebabCase(key);
      const flag =
        flags.get(alias)?.name === key
          ? `--${alias}`
          : flags.get(key)?.name === key
            ? `--${key}`
            : `${key} (via --input)`;
      const schema: JsonSchema = isPlainRecord(rawSchema) ? rawSchema : {};
      const type = formatSchemaType(schema, tool.inputSchema);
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

function formatSchemaType(schema: JsonSchema, rootSchema: JsonSchema): string {
  const { types, nullable } = inspectFlagSchema(schema, rootSchema);
  if (nullable) types.push("null");
  return types.join("|") || "any";
}

function formatTable(rows: Record<string, unknown>[]): string {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].slice(0, 6);
  if (cols.length === 0) return "";
  const widths = cols.map((col) => {
    let max = Math.max(1, col.length);
    for (const row of rows) {
      const len = formatCell(row[col]).length;
      if (len > max) max = len;
    }
    return Math.min(40, max);
  });
  const header = cols
    .map((c, i) => {
      const w = widths[i]!;
      return c.length > w ? `${c.slice(0, w - 1)}…` : c.padEnd(w);
    })
    .join("  ");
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
