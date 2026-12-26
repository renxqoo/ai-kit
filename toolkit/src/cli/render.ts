import type { AppOptions, CliIo } from "./types.js";
import { exportData, projectFields, formatTable } from "./export.js";
import { EMAIL_EXAMPLE } from "./examples.js";
import type { ToolOptions } from "./options.js";
import { dirname } from "node:path";
import { serializeError, type AiKitError } from "../core/errors/index.js";
import {
  hasControlChars,
  schemasAtValue,
  isPlainRecord,
  type StructuredData,
  type ToolDescriptor,
  type ToolMeta,
} from "../core/tool/contract-entry.js";
import { toolCommand } from "./argv.js";
import { fieldLabel, toolFields } from "./fields.js";

/** Always emits compact JSON terminated with `\n`. */
function renderJsonSuccess(source: string, data: StructuredData, meta?: ToolMeta): string {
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
  reserved?: readonly string[],
): string {
  const lines = [`Error [${error.category}/${error.subtype}]: ${error.message}`];
  const { details } = serializeError(error);
  if (
    Array.isArray(details?.results) &&
    ["batch_failed", "cancelled", "payload_too_large"].includes(error.subtype)
  ) {
    const failures = details.results.flatMap((row, index) =>
      row?.ok ? [] : [String(index + 1) + " (" + (row?.error?.subtype ?? "skipped") + ")"],
    );
    if (failures.length) lines.push("Incomplete items " + failures.join(", "));
  }
  if (typeof details?.taskId === "string") {
    lines.push("Task ID " + JSON.stringify(details.taskId));
  }
  if (error.subtype === "missing_client_id" && hasAuth) {
    lines.push(
      "Configure an OAuth client ID or run `" +
        bin +
        " auth register` if the provider supports registration.",
    );
  } else if (error.subtype === "tool_disabled" || details?.catalogOutdated) {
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
      const { properties, required, flags, schemaFor } = toolFields(tool, reserved);
      const rawIssues = details?.issues;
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
        const email =
          key &&
          tail.length === 0 &&
          [...schemasAtValue(tool.inputSchema, schemaFor(key).schema)].some(
            (node) => node.format === "email",
          );
        const message =
          email && /pattern|format|email/i.test(issue.message)
            ? "Enter a valid email, e.g. " + EMAIL_EXAMPLE
            : issue.message.includes("must match pattern")
              ? "Value does not match the required pattern"
              : issue.message;
        lines.push(`  ${[label, ...tail].join(".")} — ${message}`);
      }
      // Ajv fails fast. If a required option is missing, show all absent CLI
      // flags together without collecting an unbounded list of schema errors.
      if (input && missing.size)
        for (const key of required) {
          if (!Object.hasOwn(input, key)) missing.add(fieldLabel(key, flags));
        }
      if (missing.size) lines.push("Missing required parameters: " + [...missing].join(", "));
      lines.push(`Run \`${bin} ${toolCommand(tool.name)} --help\` for parameters.`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function quote(value: string): string {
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

function renderPage(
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

function renderHumanData(data: StructuredData, fields?: string[]): string {
  if (data === null) return "(empty)\n";
  if (Array.isArray(data)) {
    if (data.length === 0) return "(no items)\n";
    if (data.every((item) => isPlainRecord(item))) {
      const rendered = formatTable(data as Record<string, unknown>[], fields);
      if (rendered) return `${rendered}\n`;
    }
  }
  return `${JSON.stringify(data, null, 2)}\n`;
}

export function createWriter(options: AppOptions) {
  return function writeSuccess(
    io: CliIo,
    human: boolean,
    source: string | ToolDescriptor,
    data: StructuredData,
    meta?: ToolMeta,
    pageLimit?: number,
    output: ToolOptions = {},
  ): number {
    if (output.fields && !output.batch) data = projectFields(data, output.fields);
    if (output.format) {
      io.stdout.write(exportData(data, output.format, output.fields, output.batch));
      return 0;
    }
    const name = typeof source === "string" ? source : source.name;
    const custom = options.humanFormatters?.[name];
    if (!human) {
      io.stdout.write(renderJsonSuccess(name, data, meta));
    } else if (custom && !output.fields && !output.batch) {
      io.stdout.write(`${custom(data, meta)}\n`);
    } else {
      const preview = meta?.dryRun ? "Dry run — preview only\n" : "";
      const page =
        typeof source !== "string" && meta
          ? renderPage(source, meta, pageLimit, Array.isArray(data) ? data.length : undefined)
          : "";
      io.stdout.write(preview + renderHumanData(data, output.fields) + page);
    }
    return 0;
  };
}
