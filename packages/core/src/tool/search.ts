import type { ToolDescriptor } from "./types.js";

/** Match tools across name, group, description, and usageHint using AND-ed case-insensitive terms. */
export function filterToolsByQuery(
  tools: readonly ToolDescriptor[],
  query: string,
): readonly ToolDescriptor[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return tools;
  return tools.filter((tool) => {
    const haystack =
      `${tool.name} ${tool.group ?? ""} ${tool.description} ${tool.usageHint ?? ""}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
