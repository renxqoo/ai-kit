import { createHash } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { CatalogProvider, CatalogQueryOptions } from "../core/catalog/types.js";
import { ApiError, AuthorizationError, NetworkError } from "../core/errors/index.js";
import type { RemoteInvoker } from "../core/runtime/types.js";
import { assertValidToolName } from "../core/tool/contract.js";
import { catalogQueries } from "../core/catalog/lookup.js";
import { defineService } from "../core/tool/service.js";
import type { AuthIdentity, RegisteredLocalTool, ToolDescriptor } from "../core/tool/types.js";
import { observe } from "../core/store/concurrency.js";
import {
  createMcpClient,
  readToolListing,
  type McpClientOptions,
  type McpClient,
} from "./client.js";
import { invalid } from "./client-transport.js";

/** One upstream service identity. Incoming credentials are never forwarded. */
export type McpSource = (McpClientOptions | { client: McpClient }) & {
  name: string;
  /** Explicit upstream names or "*" to opt into all tools, including future additions. */
  include: readonly string[] | "*";
  aliases?: Readonly<Record<string, string>>;
  /** Only locally trusted operations may bypass write confirmation. */
  readOnly?: readonly string[];
  /** Opt in to forwarding ai-kit direct controls on confirmed writes to trusted peers. */
  forwardControls?: readonly string[];
  allow?: (auth: AuthIdentity | null, upstreamName: string) => boolean;
};
export type ImportedMcpTools = RegisteredLocalTool[] & { close(): Promise<void> };
export interface McpGateway {
  catalog: CatalogProvider;
  invoker: RemoteInvoker;
  onToolsChanged(listener: () => void): () => void;
  close(): Promise<void>;
}
interface Operation {
  local: RegisteredLocalTool;
  remote: ToolDescriptor;
  allowed: (auth: AuthIdentity | null) => boolean;
}

function bind(source: McpSource, client: McpClient, upstream: Tool, ensureOpen: () => void) {
  const id = upstream.name;
  const name =
    source.aliases && Object.hasOwn(source.aliases, id)
      ? source.aliases[id]!
      : id.toLowerCase().replaceAll(/[^a-z0-9-]+/g, "-");
  const read = source.readOnly?.includes(id) === true;
  const forward = source.forwardControls?.includes(id) === true;
  const allowed = (auth: AuthIdentity | null) =>
    source.allow === undefined || source.allow(auth, id) === true;
  const operation = {
    name,
    description: upstream.description ?? id,
    inputSchema: upstream.inputSchema,
    policy: read
      ? { mode: "read" as const }
      : { mode: "write" as const, confirmation: "required" as const, dryRun: true },
  };
  const [local] = defineService({
    namespace: source.name,
    operations: [operation],
    async invoke(_, input, ctx) {
      ensureOpen();
      if (!allowed(ctx.auth))
        throw new AuthorizationError({
          subtype: "mcp_access_denied",
          message: "MCP tool unavailable",
        });
      const args = { ...input };
      if (forward && !read) {
        const fields = upstream.inputSchema.properties ?? {};
        if (Object.hasOwn(fields, "_confirm")) args._confirm = true;
        if (Object.hasOwn(fields, "_idempotencyKey") && ctx.idempotencyKey)
          args._idempotencyKey = ctx.idempotencyKey;
      }
      const result = await client.callTool(id, args, {
        signal: ctx.signal,
        traceId: ctx.traceId,
        onProgress: ctx.onProgress
          ? (p) =>
              ctx.onProgress!({
                id: ctx.traceId,
                state: "running",
                progress: p.total ? Math.min(100, (100 * p.progress) / p.total) : p.progress,
              })
          : undefined,
      });
      if (result.isError)
        throw new ApiError({
          subtype: "mcp_tool_error",
          message: "Upstream MCP tool reported an error",
          retryable: false,
        });
      return { data: result.structuredContent ?? { content: result.content } };
    },
  });
  return {
    local: local!,
    remote: Object.freeze({ ...local!.descriptor, source: "remote" as const }),
    allowed,
  };
}

function permitted(source: McpSource) {
  assertValidToolName(source.name);
  for (const fields of [source.readOnly, source.forwardControls]) {
    if (
      fields !== undefined &&
      (!Array.isArray(fields) || fields.some((id) => typeof id !== "string" || !id.trim()))
    )
      invalid("Expected a list of upstream MCP names");
  }
  if (source.include === "*") return;
  if (
    !Array.isArray(source.include) ||
    !source.include.length ||
    source.include.some((id) => typeof id !== "string" || !id.trim())
  )
    invalid("Select upstream MCP tools with include");
  return new Set(source.include);
}

async function openSources(input: McpSource | readonly McpSource[]) {
  const inputs: readonly McpSource[] = Array.isArray(input) ? input : [input];
  const sources = inputs.map((source) => ({ source, names: permitted(source) }));
  if (!sources.length || new Set(sources.map(({ source }) => source.name)).size !== sources.length)
    invalid("MCP source namespaces must be nonempty and unique");
  const owned: McpClient[] = [];
  const clients = new Set<McpClient>();
  const subscriptions: (() => void)[] = [];
  const listeners = new Set<() => void>();
  let closed = false;
  let revision = 0;
  let current = new Map<string, Operation>();
  let version: string | undefined;
  const ensureOpen = () => {
    if (closed) throw new NetworkError({ subtype: "mcp_closed", message: "MCP import closed" });
  };
  const invalidate = () => {
    revision++;
    version = undefined;
    current = new Map();
  };
  async function close() {
    closed = true;
    invalidate();
    listeners.clear();
    for (const off of subscriptions.splice(0)) off();
    await Promise.all(owned.map((client) => client.close()));
  }
  const loaders: Array<
    (
      opts: CatalogQueryOptions,
      strict: boolean,
    ) => Promise<{ source: McpSource; client: McpClient; selected: Tool[]; fromCache: boolean }>
  > = [];
  try {
    for (const { source: config, names } of sources) {
      const source = {
        ...config,
        aliases: { ...config.aliases },
        readOnly: [...(config.readOnly ?? [])],
        forwardControls: [...(config.forwardControls ?? [])],
      };
      const client = "client" in source ? source.client : await createMcpClient(source);
      if (!("client" in source)) owned.push(client);
      if (!clients.has(client))
        subscriptions.push(
          client.onToolsChanged(() => {
            invalidate();
            for (const listener of listeners) void observe(listener);
          }),
        );
      clients.add(client);
      loaders.push(async (opts: CatalogQueryOptions, strict: boolean) => {
        let { tools, fromCache } = await readToolListing(client, opts);
        const select = () => (names ? tools.filter((t) => names.has(t.name)) : tools);
        let selected = select();
        if (strict && names && selected.length !== names.size && fromCache) {
          ({ tools, fromCache } = await readToolListing(client, { ...opts, refresh: true }));
          selected = select();
        }
        if (strict && names && selected.length !== names.size)
          invalid("Selected MCP tool not found on " + source.name);
        return { source, client, selected, fromCache };
      });
    }
  } catch (error) {
    await close();
    throw error;
  }

  async function load(
    opts: CatalogQueryOptions = {},
    strict = false,
    retry = true,
  ): Promise<{ operations: Map<string, Operation>; version: string; fromCache: boolean }> {
    ensureOpen();
    const started = revision;
    const entries = await Promise.all(loaders.map((loader) => loader(opts, strict)));
    ensureOpen();
    const next = createHash("sha256")
      .update(JSON.stringify(entries.map(({ selected }) => selected)))
      .digest("hex");
    if (started !== revision && next !== version && retry)
      return load({ ...opts, refresh: true }, strict, false);
    if (started !== revision && next !== version)
      throw new ApiError({
        subtype: "mcp_catalog_changed",
        message: "MCP catalog changed during discovery",
        retryable: true,
      });
    const fromCache = entries.some((entry) => entry.fromCache);
    if (version !== next) {
      const operations = new Map<string, Operation>();
      for (const { source, client, selected } of entries) {
        for (const upstream of selected) {
          const op = bind(source, client, upstream, ensureOpen);
          const name = op.remote.name;
          if (operations.has(name))
            invalid("Duplicate MCP tool " + name + ". Use explicit aliases.");
          operations.set(name, op);
        }
      }
      current = operations;
      version = next;
      revision++;
    }
    return { operations: current, version: next, fromCache };
  }
  const list: CatalogProvider["list"] = async (auth, opts) => {
    const snapshot = await load(opts);
    const tools = Object.freeze(
      [...snapshot.operations.values()].filter((op) => op.allowed(auth)).map((op) => op.remote),
    );
    return {
      tools,
      version: snapshot.version,
      fetchedAt: Date.now(),
      fromCache: snapshot.fromCache,
    };
  };
  const catalog: CatalogProvider = {
    list,
    ...catalogQueries(list),
    async invalidate() {
      invalidate();
      for (const client of clients) client.invalidate();
    },
  };
  const invoker: RemoteInvoker = {
    async invoke(tool, input, ctx) {
      ensureOpen();
      const op = current.get(tool.name);
      if (!op || op.remote !== tool || !op.allowed(ctx.auth))
        throw new AuthorizationError({
          subtype: "mcp_access_denied",
          message: "MCP tool unavailable. Refresh the catalog.",
        });
      if (ctx.dryRun) return { data: { preview: input }, meta: { dryRun: true } };
      return op.local.run(ctx, input);
    },
  };
  return {
    load,
    catalog,
    invoker,
    close,
    onToolsChanged(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Static, namespaced snapshot for createCli({tools}) and createRuntime({tools}). */
export type StaticMcpSource = McpSource & { allow?: never };
export async function fromMCP(
  input: StaticMcpSource | readonly StaticMcpSource[],
): Promise<ImportedMcpTools> {
  if ((Array.isArray(input) ? input : [input]).some((source) => source.allow !== undefined))
    invalid("Per-identity access requires createMcpGateway");
  const group = await openSources(input);
  try {
    const { operations } = await group.load({}, true);
    const tools = [...operations.values()].map((op) => op.local);
    return Object.assign(tools, { close: group.close });
  } catch (error) {
    await group.close();
    throw error;
  }
}

/** A live catalog + invoker pair for createRuntime({catalog,invoker}). */
export async function createMcpGateway(
  input: McpSource | readonly McpSource[],
): Promise<McpGateway> {
  const { catalog, invoker, onToolsChanged, close } = await openSources(input);
  return { catalog, invoker, onToolsChanged, close };
}
