import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  McpError,
  ErrorCode,
  type Prompt,
  type Resource,
  type GetPromptResult,
  type ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { AuthResolver } from "../core/auth/types.js";
import { ValidationError } from "../core/errors/index.js";
import { resolveIdentity } from "../core/runtime/identity.js";
import type { AuthIdentity } from "../core/tool/types.js";
import type { McpServerBridgeOptions } from "./types.js";

export interface McpContentContext {
  auth: AuthIdentity | null;
  signal: AbortSignal;
}
type Access = { visible?: (context: McpContentContext) => boolean | Promise<boolean> };
export type McpResource = Resource &
  Access & {
    read(
      ctx: McpContentContext,
    ): string | ReadResourceResult | Promise<string | ReadResourceResult>;
  };
export type McpPrompt = Prompt &
  Access & {
    get(
      args: Record<string, string>,
      ctx: McpContentContext,
    ): string | GetPromptResult | Promise<string | GetPromptResult>;
  };

function index<T>(values: readonly T[], key: (item: T) => string) {
  const map = new Map<string, T>();
  for (const item of values) {
    const id = key(item);
    if (!id?.trim() || map.has(id))
      throw new ValidationError({
        subtype: "invalid_argument",
        message: "Missing or duplicate MCP content identifier",
      });
    map.set(id, item);
  }
  return map;
}

const catalogs = new WeakMap<
  McpServerBridgeOptions,
  { resources: Map<string, McpResource>; prompts: Map<string, McpPrompt> }
>();
export function prepareContent(options: McpServerBridgeOptions) {
  let catalog = catalogs.get(options);
  if (!catalog) {
    catalog = {
      resources: index(options.resources ?? [], (r) => r.uri),
      prompts: index(options.prompts ?? [], (p) => p.name),
    };
    for (const resource of catalog.resources.values()) {
      if (
        !URL.canParse(resource.uri) ||
        !resource.name?.trim() ||
        typeof resource.read !== "function"
      )
        throw new ValidationError({ subtype: "invalid_argument", message: "Invalid MCP resource" });
    }
    for (const prompt of catalog.prompts.values()) {
      if (typeof prompt.get !== "function")
        throw new ValidationError({ subtype: "invalid_argument", message: "Invalid MCP prompt" });
      index(prompt.arguments ?? [], (a) => a.name);
    }
    catalogs.set(options, catalog);
  }
  return catalog;
}

export function registerContent(
  server: McpServer["server"],
  options: McpServerBridgeOptions,
  context: (extra: { authInfo?: AuthInfo; signal: AbortSignal }) => {
    auth?: AuthResolver;
    signal: AbortSignal;
  },
) {
  async function run<T>(
    extra: { authInfo?: AuthInfo; signal: AbortSignal },
    execute: (ctx: McpContentContext) => Promise<T>,
  ) {
    try {
      const { auth, signal } = context(extra);
      const identity = await resolveIdentity(auth ?? options.runtime.defaultAuth, signal);
      signal.throwIfAborted();
      return await execute({ auth: identity, signal });
    } catch (error) {
      if (error instanceof McpError) throw error;
      throw new McpError(ErrorCode.InternalError, "MCP content unavailable");
    }
  }
  const missing = () => new McpError(ErrorCode.InvalidParams, "Unknown or unavailable MCP content");
  const { resources, prompts } = prepareContent(options);
  if (resources.size) {
    server.registerCapabilities({ resources: {} });
    server.setRequestHandler(ListResourcesRequestSchema, (_, extra) =>
      run(extra, async (ctx) => {
        const listed: Resource[] = [];
        for (const { visible, read: _read, ...resource } of resources.values())
          if (!visible || (await visible(ctx))) listed.push(resource);
        return { resources: listed };
      }),
    );
    server.setRequestHandler(ReadResourceRequestSchema, ({ params }, extra) =>
      run(extra, async (ctx) => {
        const item = resources.get(params.uri);
        if (!item || (item.visible && !(await item.visible(ctx)))) throw missing();
        const result = await item.read(ctx);
        return typeof result === "string"
          ? { contents: [{ uri: item.uri, mimeType: item.mimeType, text: result }] }
          : result;
      }),
    );
  }
  if (prompts.size) {
    server.registerCapabilities({ prompts: {} });
    server.setRequestHandler(ListPromptsRequestSchema, (_, extra) =>
      run(extra, async (ctx) => {
        const listed: Prompt[] = [];
        for (const { visible, get: _get, ...prompt } of prompts.values())
          if (!visible || (await visible(ctx))) listed.push(prompt);
        return { prompts: listed };
      }),
    );
    server.setRequestHandler(GetPromptRequestSchema, ({ params }, extra) =>
      run(extra, async (ctx) => {
        const item = prompts.get(params.name);
        if (!item || (item.visible && !(await item.visible(ctx)))) throw missing();
        const args = params.arguments ?? {};
        const fields = item.arguments ?? [];
        if (
          fields.some((f) => f.required && !Object.hasOwn(args, f.name)) ||
          Object.keys(args).some((key) => !fields.some((f) => f.name === key))
        )
          throw new McpError(ErrorCode.InvalidParams, "Invalid prompt arguments");
        const result = await item.get(args, ctx);
        return typeof result === "string"
          ? {
              messages: [
                { role: "user" as const, content: { type: "text" as const, text: result } },
              ],
            }
          : result;
      }),
    );
  }
}
