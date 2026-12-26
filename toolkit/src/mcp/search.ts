import { createHash } from "node:crypto";
import type { CatalogSnapshot } from "../core/catalog/index.js";
import { stableSearchFields } from "../core/tool/search.js";
import { ValidationError } from "../core/errors/index.js";
import {
  filterToolsByQuery,
  type PaginationMeta,
  type ToolDescriptor,
} from "../core/tool/contract-entry.js";

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const CURSOR_PREFIX = "ai-kit:search:v1:";

export function isSearchCursor(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(CURSOR_PREFIX);
}

export function invalidSearchCursor() {
  return new ValidationError({
    subtype: "invalid_argument",
    message: "Invalid cursor or search results have changed",
    details: { param: "cursor" },
    hint: "Refresh tools/list and restart the search without a cursor.",
  });
}

export const SEARCH_PAGE_FIELDS = {
  limit: {
    type: "integer",
    minimum: 1,
    maximum: MAX_LIMIT,
    default: DEFAULT_LIMIT,
    description: "Maximum number of matching tools per page",
  },
  cursor: {
    type: "string",
    minLength: 1,
    description:
      "Pass meta.pagination.nextToken from the previous page with the same query and group",
  },
};

type Listing = readonly ToolDescriptor[];
interface SearchIndex {
  matches: Listing;
  tokenAt(offset: number): string;
}

// A listing is scoped to its actual array identity. No lookup by account name or
// version alone, and no strong reference to an evicted catalog.
const indexes = new WeakMap<Listing, Map<string, SearchIndex>>();
const MAX_QUERIES = 16;

function searchIndex(tools: Listing, version: string, query: string, group: string): SearchIndex {
  const key = JSON.stringify([version, query, group]);
  let cache = indexes.get(tools);
  const hit = cache?.get(key);
  if (cache && hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }

  let matches = query ? filterToolsByQuery(tools, query) : tools;
  if (group) matches = matches.filter((tool) => tool.group === group);
  let snapshot: ReturnType<typeof createHash> | undefined;
  const index: SearchIndex = {
    matches,
    tokenAt(offset) {
      snapshot ??= createHash("sha256").update(
        JSON.stringify([version, query, group, matches.map((tool) => tool.name)]),
      );
      return (
        CURSOR_PREFIX + offset + "." + snapshot.copy().update(String(offset)).digest("base64url")
      );
    },
  };
  if (key.length <= 2048 && stableSearchFields(tools)) {
    if (!cache) indexes.set(tools, (cache = new Map()));
    if (cache.size >= MAX_QUERIES) cache.delete(cache.keys().next().value!);
    cache.set(key, index);
  }
  return index;
}

export function searchPage(
  { tools, version }: Pick<CatalogSnapshot, "tools" | "version">,
  {
    query,
    group,
    limit = DEFAULT_LIMIT,
    cursor,
  }: {
    query: string;
    group: string;
    limit?: unknown;
    cursor?: string;
  },
): { page: readonly ToolDescriptor[]; pagination: PaginationMeta } {
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: `limit must be an integer from 1 to ${MAX_LIMIT}`,
      details: { param: "limit" },
    });
  }
  const { matches, tokenAt } = searchIndex(tools, version, query, group);
  const total = matches.length;
  const start = cursor === undefined ? 0 : Number.parseInt(cursor.slice(CURSOR_PREFIX.length), 10);
  if (
    cursor !== undefined &&
    (!Number.isInteger(start) || start < 1 || start >= total || cursor !== tokenAt(start))
  ) {
    throw invalidSearchCursor();
  }
  const end = start + limit;
  return {
    page: matches.slice(start, end),
    pagination: {
      total,
      complete: end >= total,
      ...(end < total ? { nextToken: tokenAt(end) } : {}),
    },
  };
}
