import { dirname } from "node:path";
import { serializeError, type AiKitError } from "../core/errors/index.js";
import {
  hasControlChars,
  isPlainRecord,
  schemasAtValue,
  redactSensitive,
  type JsonSchema,
  type StructuredData,
  type ToolDescriptor,
  type ToolMeta,
} from "../core/tool/contract-entry.js";
import { inspectFlagSchema, fieldLabel, toolCommand, toolFields } from "./argv.js";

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

export function renderHumanError(
  error: AiKitError,
  bin: string,
  tool?: ToolDescriptor,
  hasAuth?: boolean,
  input?: Record<string, unknown>,
): string {
  const lines = [`Error [${error.category}/${error.subtype}]: ${error.message}`];
  if (typeof error.details?.taskId === "string") {
    lines.push("Task ID " + JSON.stringify(error.details.taskId));
  }
  if (error.subtype === "missing_client_id" && hasAuth) {
    lines.push(
      "Configure an OAuth client ID or run `" +
        bin +
        " auth register` if the provider supports registration.",
    );
  } else if (error.subtype === "tool_disabled" || error.details?.catalogOutdated) {
    lines.push("Run `" + bin + " tools --refresh` to see the current commands.");
  } else if (error.category === "authentication" && hasAuth) {
    if (tool?.policy.mode === "write" && error.code === 401 && error.hint) lines.push(error.hint);
    lines.push(`Run \`${bin} auth login\` to sign in.`);
  } else if (tool && error.category === "confirmation") {
    if (tool.policy.mode === "write" && tool.policy.dryRun)
      lines.push("Preview with --dry-run first.");
    lines.push("Add --yes only after reviewing and confirming the write.");
  } else if (error.subtype === "missing_idempotency_key") {
    lines.push("Pass --idempotency-key <unique-key>. Reuse it only when retrying this operation.");
  } else {
    if (error.hint) lines.push(`Hint: ${error.hint}`);
    if (tool && error.category === "validation") {
      const { properties, required, flags } = toolFields(tool);
      const rawIssues = error.details?.issues;
      const issues = Array.isArray(rawIssues)
        ? rawIssues.filter(
            (issue) => typeof issue?.path === "string" && typeof issue.message === "string",
          )
        : [];
      if (issues.length)
        lines[0] = `Error [${error.category}/${error.subtype}]: Check the input for ${tool.name}`;
      const missing = new Set<string>();
      for (const issue of issues) {
        if (input && required.has(issue.path) && !Object.hasOwn(input, issue.path)) {
          missing.add(fieldLabel(issue.path, flags));
          continue;
        }
        const [key, ...tail] = issue.path.split(".");
        const label = key && Object.hasOwn(properties, key) ? fieldLabel(key, flags) : key;
        lines.push(`  ${[label, ...tail].join(".")} — ${issue.message}`);
      }
      if (missing.size) lines.push("Missing required parameters: " + [...missing].join(", "));
      lines.push(`Run \`${bin} ${toolCommand(tool.name)} --help\` for parameters.`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function renderInstallation(
  name: string,
  result: { version: string; status: string; path: string; onPath: boolean },
  hasAuth: boolean,
): string {
  const lines = [`${name} ${result.version} ${result.status} at ${result.path}`];
  if (!result.onPath) {
    const dir = dirname(result.path);
    if (process.platform === "win32") lines.push(`Add ${dir} to PATH to run ${name} by name.`);
    else lines.push(`For this terminal, run: export PATH=${quote(dir)}:"$PATH"`);
  }
  lines.push(`Next: ${name} ${hasAuth && result.status === "installed" ? "auth login" : "--help"}`);
  return lines.join("\n") + "\n";
}

export function renderPage(
  tool: ToolDescriptor,
  meta: ToolMeta,
  pageLimit?: number,
  rows?: number,
): string {
  const page = meta.pagination;
  if (!page) return "";
  const shown = meta.count ?? rows;
  const count =
    shown === undefined ? "" : `${shown} shown${page.total == null ? "" : " of " + page.total}. `;
  if (page.complete) return count + "No more pages.\n";
  const { properties, flags, canPage } = toolFields(tool);
  if (
    typeof page.nextToken !== "string" ||
    !page.nextToken ||
    hasControlChars(page.nextToken) ||
    !Object.hasOwn(properties, "nextToken")
  )
    return count + "More pages available. See --json for details.\n";
  const cursor = fieldLabel("nextToken", flags);
  const all = canPage && rows !== undefined ? (pageLimit ? " --all" : " or use --all") : "";
  const next = cursor.startsWith("--")
    ? cursor + "=" + quote(page.nextToken)
    : "nextToken via --input";
  const status = pageLimit ? "Page limit reached" : "More available";
  return count + `${status}. Keep the same filters and pass ${next}${all}.\n`;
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
  standalone?: boolean;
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
    "  tools [query] --verbose            Include schemas, policies, and examples",
    "  describe <tool> [--refresh]        Inspect a tool's full JSON Schema, policy, and examples",
  ];
  if (options.hasAuth) {
    lines.push("  auth login|status|logout|register  Manage OAuth 2.1 authentication");
  }
  if (options.hasMcp) {
    lines.push(
      "  mcp                                Start a local stdio MCP server",
      "  mcp config                         Print client settings for this executable",
    );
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
  if (options.standalone)
    lines.push(
      "  --install [--dir <path>]           Install or update this executable (default ~/.local/bin)",
    );
  if (tools.length > 0) {
    lines.push(
      "",
      `Run \`${name} ${toolCommand(tools[0]!.name)} --help\` for parameters, or \`${name} <group> --help\` for group commands.`,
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

  const { properties: props, required, flags, canPage } = toolFields(tool);
  const entries = Object.entries(props);
  if (entries.length > 0) {
    lines.push("", "Parameters:");
    for (const [key, rawSchema] of entries) {
      const flag = fieldLabel(key, flags);
      const schema: JsonSchema = isPlainRecord(rawSchema) ? rawSchema : {};
      const type = formatSchemaType(schema, tool.inputSchema);
      const req = required.has(key) ? " (required)" : "";
      const desc = typeof schema.description === "string" ? ` — ${schema.description}` : "";
      const details = formatConstraints(schema, tool.inputSchema);
      const pos = tool.positionalArgs?.includes(key) ? " (or positional)" : "";
      lines.push(`  ${flag.padEnd(22)} ${type}${req}${pos}${details}${desc}`);
    }
  }

  lines.push(
    "",
    "Input & safety flags:",
    "  --input <json>                     Provide complete JSON document input",
    "  --input-file <path>                Read JSON input from a file",
  );
  if (canPage) {
    lines.push(
      "  --all[=<pages>]                    Collect array pages (default 50, maximum 100)",
    );
  }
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
  if (tool.examples?.length) {
    lines.push("", "Examples:");
    const write = tool.policy.mode === "write" ? tool.policy : undefined;
    for (const example of tool.examples.slice(0, 3)) {
      const json = JSON.stringify(redactSensitive(example, write?.sensitiveFields));
      lines.push(
        write && !write.dryRun
          ? "  " + json
          : `  ${binName} ${toolCommand(tool.name)}${write ? " --dry-run" : ""} --input ${quote(json)}`,
      );
    }
  }
  if (tool.usageHint) lines.push("", `Hint: ${tool.usageHint}`);
  return `${lines.join("\n")}\n`;
}

function formatConstraints(schema: JsonSchema, root: JsonSchema): string {
  const hints = new Set<string>();
  for (const node of schemasAtValue(root, schema, false)) {
    if (Array.isArray(node.enum))
      hints.add(node.enum.map((value) => JSON.stringify(value)).join(" | "));
    if (Object.hasOwn(node, "const")) hints.add(JSON.stringify(node.const));
    if (node.minimum != null || node.maximum != null)
      hints.add(`${node.minimum ?? ""}..${node.maximum ?? ""}`);
    if (node.minLength != null || node.maxLength != null)
      hints.add(`length: ${node.minLength ?? ""}..${node.maxLength ?? ""}`);
    if (node.default !== undefined) hints.add("default: " + JSON.stringify(node.default));
  }
  const { types } = inspectFlagSchema(schema, root);
  if (types.length === 1 && types[0] === "boolean") hints.add("true | false");
  if (types.length === 1 && types[0] === "array") hints.add("repeat flag for each item");
  return hints.size ? " [" + [...hints].join(", ") + "]" : "";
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
