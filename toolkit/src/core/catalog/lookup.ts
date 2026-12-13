import type { CatalogSnapshot } from "./types.js";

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
