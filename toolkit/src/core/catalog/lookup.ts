import { InternalError } from "../errors/index.js";
import { filterToolsByQuery } from "../tool/search.js";
import type { CatalogProvider, CatalogSnapshot } from "./types.js";

/** Check before merging, since a Map would silently retain the last duplicate. */
export function assertUniqueNames(tools: CatalogSnapshot["tools"]) {
  const names = new Set<string>();
  for (const { name } of tools) {
    if (names.has(name)) {
      throw new InternalError({
        subtype: "invalid_catalog_response",
        message: `Duplicate catalog tool name "${name}"`,
      });
    }
    names.add(name);
  }
}

/** Resolve a route against one snapshot, refreshing only an inconclusive cached miss.
 * A failed revalidation already contacted the gateway. It can establish a hit, never absence.
 */
export async function selectFromCatalog<
  Listing extends Pick<CatalogSnapshot, "tools" | "fromCache" | "offlineError">,
  Match,
>(
  load: (refresh: boolean) => Promise<Listing>,
  select: (tools: Listing["tools"]) => Match | null | undefined,
  { refresh = false, initial }: { refresh?: boolean; initial?: Listing } = {},
) {
  let listed = initial ?? (await load(refresh));
  for (;;) {
    const match = select(listed.tools);
    if (match != null) return { listed, match, refreshed: refresh };
    if (listed.offlineError) throw listed.offlineError;
    if (refresh || listed.fromCache === false) return { listed, match: null, refreshed: refresh };
    refresh = true;
    listed = await load(true);
  }
}

/** Derive all lookups from the same validated listing used for dispatch. */
export function catalogQueries(
  list: CatalogProvider["list"],
): Pick<CatalogProvider, "get" | "search"> {
  return {
    async get(name, auth, opts) {
      const { match } = await selectFromCatalog(
        (refresh) => list(auth, { ...opts, refresh }),
        (tools) => tools.find((tool) => tool.name === name),
        { refresh: opts?.refresh },
      );
      return match;
    },
    async search(query, auth, opts) {
      const snapshot = await list(auth, opts);
      return filterToolsByQuery(snapshot.tools, query);
    },
  };
}
