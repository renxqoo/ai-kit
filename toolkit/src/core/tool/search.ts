import { isPlainRecord } from "./json.js";
import type { ToolDescriptor } from "./types.js";

const haystackCache = new WeakMap<ToolDescriptor, string>();
const queryCache = new WeakMap<readonly ToolDescriptor[], Map<string, readonly ToolDescriptor[]>>();
const MAX_CACHED_QUERIES = 32;

function getHaystack(tool: ToolDescriptor, stable: boolean): string {
  const cached = stable ? haystackCache.get(tool) : undefined;
  if (cached !== undefined) return cached;
  const text =
    `${tool.name} ${tool.group ?? ""} ${tool.description} ${tool.usageHint ?? ""}`.toLowerCase();
  if (stable) haystackCache.set(tool, text);
  return text;
}

/** Match tools across name, group, description, and usageHint using AND-ed case-insensitive terms. */
export function filterToolsByQuery(
  tools: readonly ToolDescriptor[],
  query: string,
): readonly ToolDescriptor[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return tools;
  const stable = trimmed.length <= 512 && stableSearchFields(tools);
  if (stable) {
    let cache = queryCache.get(tools);
    const hit = cache?.get(trimmed);
    if (cache && hit) {
      cache.delete(trimmed);
      cache.set(trimmed, hit);
      return hit;
    }
    const terms = trimmed.split(/\s+/);
    const matched = Object.freeze(matchAll(tools, terms, true));
    if (!cache) queryCache.set(tools, (cache = new Map()));
    if (cache.size >= MAX_CACHED_QUERIES) cache.delete(cache.keys().next().value!);
    cache.set(trimmed, matched);
    return matched;
  }
  const terms = trimmed.split(/\s+/);
  return matchAll(tools, terms, false);
}

function matchAll(
  tools: readonly ToolDescriptor[],
  terms: readonly string[],
  stable: boolean,
): readonly ToolDescriptor[] {
  const result: ToolDescriptor[] = [];
  const termCount = terms.length;
  outer: for (let i = 0; i < tools.length; i++) {
    const tool = tools[i]!;
    const haystack = getHaystack(tool, stable);
    for (let j = 0; j < termCount; j++) {
      if (!haystack.includes(terms[j]!)) continue outer;
    }
    result.push(tool);
  }
  return result;
}

export function summarizeTools(tools: readonly ToolDescriptor[], { includeSource = false } = {}) {
  return tools.map((t) => ({
    name: t.name,
    ...(t.group ? { group: t.group } : {}),
    mode: t.policy.mode,
    ...(includeSource ? { source: t.source } : {}),
    description: t.description,
  }));
}

const stableListings = new WeakSet<readonly ToolDescriptor[]>();

/** Only cache ordered search fields when neither slots nor their values can change. */
export function stableSearchFields(tools: readonly ToolDescriptor[]): boolean {
  if (stableListings.has(tools)) return true;
  if (!Object.isFrozen(tools)) return false;
  const fields = ["name", "group", "description", "usageHint"];
  for (let i = 0; i < tools.length; i++) {
    const slot = Object.getOwnPropertyDescriptor(tools, i);
    if (!slot || !("value" in slot)) return false;
    const tool: unknown = slot.value;
    if (!isPlainRecord(tool) || !Object.isFrozen(tool)) return false;
    for (const key of fields) {
      if (key in tool) {
        const property = Object.getOwnPropertyDescriptor(tool, key);
        if (
          !property ||
          property.get ||
          (property.value !== undefined && typeof property.value !== "string")
        )
          return false;
      }
    }
  }
  stableListings.add(tools);
  return true;
}
