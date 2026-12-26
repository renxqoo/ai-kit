import { schemasAtValue, type ToolDescriptor } from "../core/tool/contract-entry.js";
import { toolCommand } from "./argv.js";
import { fieldLabel, toolFields, type FlagSchema } from "./fields.js";
import { ALL_LIMITS } from "./pagination.js";
import { sampleInputs } from "./examples.js";
import { optionHelp, toolOptions } from "./options.js";
import { quote } from "./render.js";

import type { CliMcpAdapter } from "./types.js";

interface AppHelpOptions {
  hasAuth: boolean;
  mcp?: CliMcpAdapter;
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
    "  completion bash|zsh|fish           Print a shell completion script",
    "  tools [query] [--refresh]          List or search available tools for the current account",
    "  tools [query] --verbose            Include schemas, policies, and examples",
    "  describe <tool> [--refresh]        Inspect a tool's full JSON Schema, policy, and examples",
  ];
  if (options.hasAuth) {
    lines.push("  auth login|status|logout  Manage credentials. See auth --help for all commands");
  }
  if (options.mcp) {
    lines.push("  mcp                                Start a local stdio MCP server");
    if (options.mcp.commands) lines.push(...options.mcp.commands.help);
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
    "  --examples                         Show sample inputs for available commands",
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

export function renderToolHelp(
  binName: string,
  tool: ToolDescriptor,
  reserved?: readonly string[],
): string {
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

  const fields = toolFields(tool, reserved);
  const { properties, required, flags, canPage, schemaFor } = fields;
  const entries = Object.keys(properties);
  if (entries.length > 0) {
    lines.push("", "Parameters:");
    for (const key of entries) {
      const flag = fieldLabel(key, flags);
      const field = schemaFor(key);
      const { schema, types, nullable } = field;
      const type = (nullable ? [...types, "null"] : types).join("|") || "any";
      const req = required.has(key) ? " (required)" : "";
      const desc = typeof schema.description === "string" ? ` — ${schema.description}` : "";
      const details = formatConstraints(field);
      const pos = tool.positionalArgs?.includes(key) ? " (or positional)" : "";
      lines.push(`  ${flag.padEnd(22)} ${type}${req}${pos}${details}${desc}`);
    }
  }

  lines.push(
    "",
    "Input & safety flags:",
    "  --input <json>                     Provide complete JSON document input",
    "  --input-file <path>                Read an object or batch array (use - for stdin)",
    ...[...toolOptions(fields)].map(([flag, key]) => "  --" + flag.padEnd(31) + optionHelp[key]),
  );
  if (canPage) {
    lines.push(
      `  --all[=<pages>]                    Collect array pages (default ${ALL_LIMITS.defaultPages}, maximum ${ALL_LIMITS.maxPages}, up to ${ALL_LIMITS.maxMiB} MiB)`,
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
  if (tool.examples?.length) lines.push("", renderExamples(binName, tool).trimEnd());
  if (tool.usageHint) lines.push("", `Hint: ${tool.usageHint}`);
  return `${lines.join("\n")}\n`;
}

function formatConstraints({ schema, root, types, itemAt }: FlagSchema): string {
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
  if (types.length === 1 && types[0] === "boolean") hints.add("true | false");
  if (itemAt) hints.add("repeat flag for each item");
  return hints.size ? " [" + [...hints].join(", ") + "]" : "";
}

export function renderExamples(binName: string, tool: ToolDescriptor) {
  const lines = ["Examples:"];
  const write = tool.policy.mode === "write" ? tool.policy : undefined;
  for (const example of sampleInputs(tool)) {
    const json = JSON.stringify(example);
    lines.push(
      write && !write.dryRun
        ? "  " + json
        : "  " +
            binName +
            " " +
            toolCommand(tool.name) +
            (write ? " --dry-run" : "") +
            " --input " +
            quote(json),
    );
  }
  return lines.join("\n") + "\n";
}

export function renderCatalogExamples(bin: string, tools: readonly ToolDescriptor[], max = 30) {
  const selected = tools.slice(0, Math.max(1, max));
  return (
    selected.map((tool) => tool.name + "\n" + renderExamples(bin, tool)).join("\n") +
    (tools.length > selected.length ? "Run a command with --examples for more.\n" : "")
  );
}
