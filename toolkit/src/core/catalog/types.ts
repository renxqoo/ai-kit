import type { AiKitError } from "../errors/index.js";
import type { FetchLike } from "../http/transport.js";
import type { AuthIdentity, ToolDescriptor } from "../tool/types.js";

export interface CatalogSnapshot {
  readonly version: string;
  readonly etag?: string;
  readonly fetchedAt: number;
  readonly tools: readonly ToolDescriptor[];
  /** True for a cache hit or stale fallback, false for a fresh or revalidated snapshot. */
  readonly fromCache?: boolean;
  /** This read already tried the gateway. A stale snapshot cannot establish absence. */
  readonly offlineError?: AiKitError;
}

export interface CatalogQueryOptions {
  /** Force a fresh read from the authoritative source instead of serving cache. */
  refresh?: boolean;
  signal?: AbortSignal;
}

/** Authoritative or cached provider of tools available to a given authenticated identity. */
export interface CatalogProvider {
  /** Optional defaults for invoking tools on the same gateway as the catalog. */
  readonly gateway?: { readonly baseUrl: string; readonly fetch?: FetchLike };
  list(auth: AuthIdentity | null, options?: CatalogQueryOptions): Promise<CatalogSnapshot>;
  get(
    name: string,
    auth: AuthIdentity | null,
    options?: CatalogQueryOptions,
  ): Promise<ToolDescriptor | null>;
  search(
    query: string,
    auth: AuthIdentity | null,
    options?: CatalogQueryOptions,
  ): Promise<readonly ToolDescriptor[]>;
  /**
   * Invalidate cached catalog entries:
   * - Omit `auth` to broadcast-invalidate all cached accounts.
   * - Pass `{ subject, token: "" }` (without `scopes`) to invalidate all scope variants for that subject.
   * - Supply nonempty scopes to invalidate one scope set, or null for the public catalog.
   */
  invalidate?(auth?: AuthIdentity | null): Promise<void>;
}
