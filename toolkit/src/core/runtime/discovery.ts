import { assertInputSchema } from "../tool/schema-compiler.js";
import { assertUniqueNames, catalogQueries } from "../catalog/lookup.js";
import type { CatalogProvider, CatalogSnapshot } from "../catalog/types.js";
import { InternalError } from "../errors/index.js";
import { makeCancelledError } from "../store/concurrency.js";
import { assertExecutionPolicy } from "../tool/contract.js";
import { filterToolsByQuery, stableSearchFields } from "../tool/search.js";
import type { AnyLocalTool, ToolDescriptor } from "../tool/types.js";
import { isOfflineFallbackError, resolveIdentity, withAuthRefresh } from "./identity.js";
import type { CreateRuntimeOptions, ToolRuntime } from "./types.js";

/** Keep local registrations private while exposing the merged catalog to callers. */
export function createDiscovery({
  tools,
  catalog: remote,
  auth: defaultAuth,
}: CreateRuntimeOptions) {
  const localMap = new Map<string, AnyLocalTool>();
  for (const tool of tools ?? []) {
    assertExecutionPolicy(tool.descriptor);
    assertInputSchema(tool.descriptor.inputSchema, tool.descriptor.name);
    if (localMap.has(tool.descriptor.name)) {
      throw new InternalError({
        subtype: "duplicate_tool",
        message: `Duplicate local tool name "${tool.descriptor.name}"`,
      });
    }
    localMap.set(tool.descriptor.name, tool);
  }

  const catalog = buildCatalog(localMap, remote);
  const localOfflineDescriptors: readonly ToolDescriptor[] = Object.freeze(
    [...localMap.values()]
      .filter((t) => t.descriptor.requireAuth === false)
      .map((t) => t.descriptor),
  );

  function listLocalOfflineTools(): readonly ToolDescriptor[] {
    return localOfflineDescriptors;
  }

  const listTools: ToolRuntime["listTools"] = async (authOverride, opts) => {
    const resolver = authOverride ?? defaultAuth;
    if (opts?.signal?.aborted) {
      throw makeCancelledError("Tool listing cancelled", opts.signal.reason);
    }
    try {
      const initial = await resolveIdentity(resolver, opts?.signal, false, { discovery: true });
      const snapshot = await withAuthRefresh(resolver, initial, opts?.signal, (id) =>
        catalog.list(id, opts),
      );
      return {
        version: snapshot.version,
        tools: snapshot.tools,
        ...(snapshot.fromCache !== undefined ? { fromCache: snapshot.fromCache } : {}),
        ...(snapshot.offlineError ? { offlineError: snapshot.offlineError } : {}),
      };
    } catch (error) {
      if (
        !opts?.allowOffline ||
        opts.refresh ||
        !localOfflineDescriptors.length ||
        !isOfflineFallbackError(error)
      ) {
        throw error;
      }
      return {
        version: "local",
        tools: localOfflineDescriptors,
        fromCache: false,
        offlineError: error,
      };
    }
  };

  const describeTool: ToolRuntime["describeTool"] = async (name, authOverride, opts) => {
    if (opts?.signal?.aborted) {
      throw makeCancelledError("Tool lookup cancelled", opts.signal.reason);
    }
    const local = localMap.get(name);
    if (!remote) {
      if (local && local.descriptor.requireAuth === false) {
        return local.descriptor;
      }
      const resolver = authOverride ?? defaultAuth;
      await resolveIdentity(resolver, opts?.signal, false, { discovery: true });
      return local?.descriptor ?? null;
    }

    const resolver = authOverride ?? defaultAuth;
    try {
      const initial = await resolveIdentity(resolver, opts?.signal, false, { discovery: true });
      return await withAuthRefresh(resolver, initial, opts?.signal, (id) =>
        catalog.get(name, id, opts),
      );
    } catch (error) {
      // Preserve remote > local precedence when online, while keeping `requireAuth: false`
      // local tools inspectable when unauthenticated or when the remote gateway is unreachable.
      if (
        local &&
        local.descriptor.requireAuth === false &&
        !opts?.refresh &&
        isOfflineFallbackError(error)
      ) {
        return local.descriptor;
      }
      throw error;
    }
  };

  const searchTools: ToolRuntime["searchTools"] = async (query, authOverride, opts) => {
    const listed = await listTools(authOverride, opts);
    return filterToolsByQuery(listed.tools, query);
  };

  return {
    localMap,
    discovery: {
      catalog,
      defaultAuth,
      listTools,
      describeTool,
      searchTools,
      listLocalOfflineTools,
    },
  };
}

function buildCatalog(
  localMap: ReadonlyMap<string, AnyLocalTool>,
  remoteCatalog?: CatalogProvider,
): CatalogProvider {
  const localDescriptors = [...localMap.values()].map((t) => t.descriptor);

  if (!remoteCatalog) {
    const staticSnapshot: CatalogSnapshot = Object.freeze({
      version: "local",
      fetchedAt: Date.now(),
      fromCache: false,
      tools: Object.freeze(localDescriptors),
    });
    return {
      async list() {
        return staticSnapshot;
      },
      async get(name) {
        return localMap.get(name)?.descriptor ?? null;
      },
      async search(query) {
        return filterToolsByQuery(localDescriptors, query);
      },
    };
  }

  type Listing = readonly ToolDescriptor[];
  const mergedListings = new WeakMap<Listing, Listing>();
  const list: CatalogProvider["list"] = async (auth, opts) => {
    const remote = await remoteCatalog.list(auth, opts);
    assertUniqueNames(remote.tools);
    for (const tool of remote.tools) {
      assertExecutionPolicy(tool);
      assertInputSchema(tool.inputSchema, tool.name, true);
    }
    if (localDescriptors.length === 0) return remote;
    const cached = mergedListings.get(remote.tools);
    if (cached) return { ...remote, tools: cached };
    const merged = new Map<string, ToolDescriptor>();
    for (const tool of localDescriptors) merged.set(tool.name, tool);
    for (const tool of remote.tools) merged.set(tool.name, tool);
    const tools = Object.freeze([...merged.values()]);
    if (stableSearchFields(remote.tools) && stableSearchFields(tools)) {
      mergedListings.set(remote.tools, tools);
    }
    return { ...remote, tools };
  };
  return {
    gateway: remoteCatalog.gateway,
    list,
    ...catalogQueries(list),
    invalidate: remoteCatalog.invalidate?.bind(remoteCatalog),
  };
}
