import type { AuthIdentity, ToolDescriptor } from "../tool/types.js";

export interface CatalogSnapshot {
  readonly version: string;
  readonly etag?: string;
  readonly fetchedAt: number;
  readonly tools: readonly ToolDescriptor[];
}

export interface CatalogQueryOptions {
  /** Force a fresh read from the authoritative source instead of serving cache. */
  refresh?: boolean;
  signal?: AbortSignal;
}

/** Authoritative or cached provider of tools available to a given authenticated identity. */
export interface CatalogProvider {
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
   */
  invalidate?(auth?: AuthIdentity | null): Promise<void>;
}
