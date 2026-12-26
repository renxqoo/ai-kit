import { stringify } from "yaml";
import { isPlainRecord, type StructuredData } from "../core/tool/contract-entry.js";
import { invalidOption, type ToolOptions } from "./options.js";

export function projectFields(data: StructuredData, fields: readonly string[]): StructuredData {
  const select = (row: unknown) =>
    isPlainRecord(row)
      ? Object.fromEntries(
          fields.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]),
        )
      : row;
  if (Array.isArray(data)) return data.map(select);
  return data === null ? null : (select(data) as Record<string, unknown>);
}

function csv(value: unknown) {
  if (value == null) return "";
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function exportData(
  data: StructuredData,
  format: NonNullable<ToolOptions["format"]>,
  fields: ToolOptions["fields"],
  batch = false,
) {
  if (format === "json") return JSON.stringify(data) + "\n";
  if (format === "yaml") return stringify(data, { lineWidth: 0 });
  const values = Array.isArray(data) ? (batch ? data.flat(1) : data) : data === null ? [] : [data];
  const rows: Record<string, unknown>[] = values.map((item: unknown) =>
    isPlainRecord(item) ? item : { value: item },
  );
  const cols = fields ?? columns(rows);
  if (!cols.length) return "";
  if (format === "table") return formatTable(rows, cols) + "\n";
  checkSize(rows.length, cols.length);
  const lines = [cols.map(csv).join(",")];
  for (const row of rows)
    lines.push(cols.map((key) => (Object.hasOwn(row, key) ? csv(row[key]) : "")).join(","));
  return lines.join("\r\n") + "\r\n";
}

function columns(rows: Record<string, unknown>[], limit?: number) {
  const keys = new Set<string>();
  for (const row of rows)
    for (const key of Object.keys(row)) {
      keys.add(key);
      if (limit && keys.size === limit) return [...keys];
      if (keys.size > 128)
        invalidOption("Too many columns. Select up to 128 with --fields or use --format json");
    }
  return [...keys];
}

function checkSize(rows: number, cols: number) {
  if (rows * cols > 500_000)
    invalidOption("Too many cells. Select fewer columns with --fields or use --format json");
}

export function formatTable(rows: Record<string, unknown>[], cols = columns(rows, 6)) {
  checkSize(rows.length, cols.length);
  if (cols.length === 0) return "";
  const widths = cols.map((col) => {
    let max = Math.max(1, col.length);
    for (const row of rows) {
      const len = formatCell(Object.hasOwn(row, col) ? row[col] : null).length;
      if (len >= 40) return 40;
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
        const text = formatCell(Object.hasOwn(row, c) ? row[c] : null);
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
