import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type {
  CallToolResult,
  GetPromptResult,
  ListToolsResult,
  Progress,
  Prompt,
  ReadResourceResult,
  Resource,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { ApiError, NetworkError } from "../core/errors/index.js";
import { createCapacity, positiveLimit } from "../core/http/limits.js";
import { createSingleflight, observe, observer } from "../core/store/concurrency.js";
import { compileSchema } from "../core/tool/schema-compiler.js";
import { duration, MAX_TIMER_MS, withDeadline } from "../core/tool/deadline.js";
import {
  connectionSlot,
  invalid,
  protocolFailure,
  transportFactory,
  type McpEndpoint,
} from "./client-transport.js";

export interface McpRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  traceId?: string;
  onProgress?: (progress: Progress) => void;
}
export interface McpTrace {
  traceId: string;
  method: string;
  durationMs: number;
  ok: boolean;
  subtype?: string;
}
export type McpClientOptions = McpEndpoint & {
  timeoutMs?: number;
  signal?: AbortSignal;
  poolSize?: number;
  maxConcurrentRequests?: number;
  cacheTtlMs?: number;
  maxPages?: number;
  maxItems?: number;
  onTrace?: (record: McpTrace) => void;
};
export interface McpClient {
  listTools(options?: McpRequestOptions & { refresh?: boolean }): Promise<Tool[]>;
  listToolsPage(cursor?: string, options?: McpRequestOptions): Promise<ListToolsResult>;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: McpRequestOptions,
  ): Promise<CallToolResult>;
  listResources(options?: McpRequestOptions): Promise<Resource[]>;
  readResource(uri: string, options?: McpRequestOptions): Promise<ReadResourceResult>;
  listPrompts(options?: McpRequestOptions): Promise<Prompt[]>;
  getPrompt(
    name: string,
    args?: Record<string, string>,
    options?: McpRequestOptions,
  ): Promise<GetPromptResult>;
  onToolsChanged(listener: () => void): () => void;
  invalidate(): void;
  close(): Promise<void>;
}

type ListOptions = Parameters<McpClient["listTools"]>[0];
type ToolListing = { tools: Tool[]; fromCache: boolean };

// Keep cache provenance per request without changing the public Tool[] API.
// A custom client can only guarantee freshness on an explicit refresh.
const listings = new WeakMap<McpClient, (req: ListOptions) => Promise<ToolListing>>();
export async function readToolListing(client: McpClient, req: ListOptions): Promise<ToolListing> {
  const list = listings.get(client);
  if (list) return list(req);
  return { tools: await client.listTools(req), fromCache: !req?.refresh };
}

function indexTools(tools: Tool[], limit: number, prefix?: Map<string, Tool>) {
  if ((prefix?.size ?? 0) + tools.length > limit)
    throw new ApiError({
      subtype: "invalid_mcp_pagination",
      message: "MCP listing exceeded bounds",
    });
  const index = new Map(prefix);
  for (const tool of tools) {
    if (index.has(tool.name))
      throw new ApiError({
        subtype: "duplicate_tool",
        message: "MCP server listed duplicate tools",
      });
    index.set(tool.name, tool);
  }
  return index;
}

/** Connect eagerly, then multiplex requests over a bounded, per-endpoint pool. */
export async function createMcpClient(options: McpClientOptions): Promise<McpClient> {
  const scope = new AsyncLocalStorage<AbortSignal>();
  const timeout = duration(options.timeoutMs ?? 30000, "timeoutMs");
  const poolSize = positiveLimit(options.poolSize ?? 1, "poolSize");
  if (poolSize > 64) invalid("poolSize must be between 1 and 64");
  const capacity = options.maxConcurrentRequests ?? 512;
  const acquire = createCapacity(capacity, "maxConcurrentRequests");
  const pages = positiveLimit(options.maxPages ?? 100, "maxPages");
  const items = positiveLimit(options.maxItems ?? 10000, "maxItems");
  const ttl = options.cacheTtlMs ?? 30000;
  if (!Number.isSafeInteger(ttl) || ttl < 0) invalid("Invalid cacheTtlMs");
  const transport = transportFactory(options, scope, capacity);
  const lifetime = new AbortController();
  const listeners = new Set<() => void>();
  const flights = createSingleflight<Tool[]>("MCP listing cancelled");
  let generation = 0;
  let metadata = new Map<string, Tool>();
  let partial: { cursor: string; tools: Map<string, Tool>; seen: Set<string> } | undefined;
  let cache: { tools: Tool[]; until: number } | undefined;
  function invalidate() {
    cache = undefined;
    metadata.clear();
    partial = undefined;
    generation++;
  }
  function changed() {
    invalidate();
    for (const listener of listeners) void observe(listener);
  }
  const slots = Array.from({ length: poolSize }, (_, i) =>
    connectionSlot(
      transport.open,
      timeout,
      lifetime.signal,
      changed,
      i === 0 && options.url !== undefined ? options.authorizationCode : undefined,
    ),
  );
  let closing: Promise<void> | undefined;
  function close() {
    return (closing ??= (async () => {
      listeners.clear();
      lifetime.abort();
      invalidate();
      await Promise.all(slots.map((slot) => slot.close()));
      transport.close();
      scope.disable();
    })());
  }
  const closed = () =>
    new NetworkError({ subtype: "mcp_closed", message: "MCP client closed", retryable: false });
  async function run<T>(
    method: string,
    request: McpRequestOptions | undefined,
    work: (client: Client, signal: AbortSignal, traceId: string) => Promise<T>,
    discover = false,
  ): Promise<T> {
    if (lifetime.signal.aborted) throw closed();
    const release = acquire();
    if (!release)
      throw new NetworkError({
        subtype: "capacity_exceeded",
        message: "MCP client at capacity",
        code: 503,
        retryable: true,
      });
    const slot = slots.reduce((best, s) => (s.load < best.load ? s : best));
    slot.load++;
    const start = performance.now();
    const traceId = request?.traceId ?? randomUUID();
    let subtype: string | undefined;
    try {
      const parent = request?.signal
        ? AbortSignal.any([lifetime.signal, request.signal])
        : lifetime.signal;
      return await withDeadline(
        { timeoutMs: request?.timeoutMs ?? timeout },
        parent,
        async (signal) => {
          for (let attempt = 0; ; attempt++) {
            const connection = await slot.get(signal);
            try {
              signal.throwIfAborted();
              const { client } = connection;
              const result = await scope.run(signal, () => work(client, signal, traceId));
              if (method === "tools/call" && (result as CallToolResult).isError)
                subtype = "mcp_tool_error";
              return result;
            } catch (error) {
              const failure = protocolFailure(error);
              if (!signal.aborted && failure.subtype === "mcp_connection_failed") {
                slot.reset(connection);
                if (discover && !attempt) continue;
              }
              throw failure;
            } finally {
              await slot.release(connection);
            }
          }
        },
      );
    } catch (error) {
      const failure = lifetime.signal.aborted ? closed() : protocolFailure(error);
      subtype = failure.subtype;
      throw failure;
    } finally {
      release();
      slot.load--;
      const trace = options.onTrace;
      if (trace)
        void observe(() =>
          trace({
            traceId,
            method,
            ok: !subtype,
            subtype,
            durationMs: performance.now() - start,
          }),
        );
    }
  }
  async function collect<T>(load: (cursor?: string) => Promise<[T[], string?]>) {
    const result: T[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < pages; page++) {
      const [rows, next] = await load(cursor);
      if (rows.length + result.length > items) break;
      for (const row of rows) result.push(row);
      if (next === undefined) return result;
      if (!next || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    throw new ApiError({
      subtype: "invalid_mcp_pagination",
      message: "MCP listing exceeded bounds or repeated a cursor",
    });
  }
  const rpc = (signal: AbortSignal, req?: McpRequestOptions) => ({
    signal,
    timeout: req?.timeoutMs ?? timeout,
    onprogress: observer(req?.onProgress),
  });
  // SDK per-client metadata only covers the most recent page. Use one
  // catalog for every page and pool slot, validated by the runtime's Ajv.
  const pageOfTools = (
    client: Client,
    cursor: string | undefined,
    signal: AbortSignal,
    req?: McpRequestOptions,
  ) =>
    client.request(
      { method: "tools/list", params: { cursor } },
      ListToolsResultSchema,
      rpc(signal, req),
    );
  async function listTools(req: ListOptions) {
    let fromCache = false;
    if (lifetime.signal.aborted) throw closed();
    const tools = await withDeadline(
      { timeoutMs: req?.timeoutMs ?? timeout },
      req?.signal,
      async (signal) => {
        if (!req?.refresh && cache && cache.until > performance.now()) {
          fromCache = true;
          return cache.tools;
        }
        return flights.run(
          String(generation),
          async (shared) => {
            // Each waiter has its own deadline. The shared signal aborts as
            // soon as the last waiter leaves, regardless of who started it.
            const listing = { ...req, signal: shared, timeoutMs: MAX_TIMER_MS };
            const { started, all } = await run(
              "tools/list",
              listing,
              async (client, s) => ({
                // Reconnection invalidates the previous generation. A retry starts
                // an entirely new listing, including its first page.
                started: generation,
                all: await collect<Tool>(async (cursor) => {
                  const page = await pageOfTools(client, cursor, s, listing);
                  return [page.tools, page.nextCursor];
                }),
              }),
              true,
            );
            const index = indexTools(all, items);
            if (started === generation && !shared.aborted) {
              generation++;
              partial = undefined;
              metadata = index;
              if (ttl) cache = { tools: all, until: performance.now() + ttl };
            }
            return all;
          },
          signal,
        );
      },
    );
    return { tools: structuredClone(tools), fromCache };
  }
  const api: McpClient = {
    async listTools(req) {
      return (await listTools(req)).tools;
    },
    listToolsPage(cursor, req) {
      return run(
        "tools/list",
        req,
        async (c, s) => {
          const started = generation;
          const page = await pageOfTools(c, cursor, s, req);
          if (started !== generation || s.aborted) return page;
          // A prefix can supply new checks but cannot establish that a tool on
          // an unseen page has disappeared. Keep the last complete index until EOF.
          const continuation = partial && cursor === partial.cursor ? partial : undefined;
          const next = indexTools(structuredClone(page.tools), items, continuation?.tools);
          const seen = new Set(continuation?.seen);
          const token = page.nextCursor;
          if (token !== undefined) {
            if (!token || token === cursor || seen.has(token) || seen.size + 1 >= pages)
              throw new ApiError({
                subtype: "invalid_mcp_pagination",
                message: "MCP listing exceeded bounds or repeated a cursor",
              });
            seen.add(token);
          }
          // A standalone cursor supplies just this page, not a full replacement.
          if (cursor !== undefined && !continuation) {
            const merged = new Map([...metadata, ...(partial?.tools ?? []), ...next]);
            if (merged.size > items)
              throw new ApiError({
                subtype: "invalid_mcp_pagination",
                message: "MCP listing exceeded bounds",
              });
            metadata = merged;
            partial = undefined;
          } else if (token !== undefined) {
            partial = { cursor: token, tools: next, seen };
          } else {
            metadata = next;
            partial = undefined;
          }
          cache = undefined;
          generation++;
          return page;
        },
        true,
      );
    },
    callTool(name, args = {}, req) {
      return run("tools/call", req, async (c, s, traceId) => {
        const tool = partial?.tools.get(name) ?? metadata.get(name);
        if (tool?.execution?.taskSupport === "required")
          invalid("MCP task execution is required by " + name);
        const validate = tool?.outputSchema ? compileSchema(tool.outputSchema) : undefined;
        const result = await c.request(
          {
            method: "tools/call",
            params: { name, arguments: args, _meta: { "ai-kit/traceId": traceId } },
          },
          CallToolResultSchema,
          rpc(s, req),
        );
        if (
          validate &&
          !result.isError &&
          (!result.structuredContent || !validate(result.structuredContent))
        )
          throw new ApiError({
            subtype: "mcp_protocol_error",
            message: "MCP result violates its output schema",
            retryable: false,
          });
        return result;
      });
    },
    listResources(req) {
      return run(
        "resources/list",
        req,
        (c, s) =>
          collect<Resource>(async (cursor) => {
            const page = await c.listResources({ cursor }, rpc(s, req));
            return [page.resources, page.nextCursor];
          }),
        true,
      );
    },
    readResource(uri, req) {
      return run("resources/read", req, (c, s) => c.readResource({ uri }, rpc(s, req)));
    },
    listPrompts(req) {
      return run(
        "prompts/list",
        req,
        (c, s) =>
          collect<Prompt>(async (cursor) => {
            const page = await c.listPrompts({ cursor }, rpc(s, req));
            return [page.prompts, page.nextCursor];
          }),
        true,
      );
    },
    getPrompt(name, args = {}, req) {
      return run("prompts/get", req, (c, s) => c.getPrompt({ name, arguments: args }, rpc(s, req)));
    },
    invalidate,
    onToolsChanged(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close,
  };
  try {
    await run("initialize", { signal: options.signal }, async () => {});
    listings.set(api, listTools);
    return api;
  } catch (error) {
    await close();
    throw error;
  }
}
