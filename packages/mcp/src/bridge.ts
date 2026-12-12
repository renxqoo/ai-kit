import type { AuthResolver } from "@ai-kit/core/auth-bearer";
import { ApiError, serializeError, toAiKitError, ValidationError } from "@ai-kit/core/errors";
import type { ToolRuntime } from "@ai-kit/core/runtime";
import {
  filterToolsByQuery,
  isPlainRecord,
  type JsonSchema,
  type ToolDescriptor,
} from "@ai-kit/core/tool";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool as McpTool,
} from "@modelcontextprotocol/sdk/types.js";
import type { McpServerBridgeOptions } from "./types.js";

export const META_TOOL_SEARCH = "search_tools";
export const META_TOOL_DESCRIBE = "describe_tool";
export const META_TOOL_INVOKE = "invoke_tool";

const DEFAULT_ADAPTIVE_THRESHOLD = 25;

/** Race-free per-request AuthResolver side table keyed by SDK `AuthInfo` object identity. */
const authResolvers = new WeakMap<AuthInfo, AuthResolver>();

export function attachAuthResolver(info: AuthInfo, resolver: AuthResolver): AuthInfo {
  authResolvers.set(info, resolver);
  return info;
}

/** Convert canonical dot tool name (`orders.list`) to MCP-safe identifier (`orders_list`). */
export function toMcpToolName(canonicalName: string): string {
  return canonicalName.replace(/\./g, "_");
}

/** Build an `McpServer` wired dynamically to `@ai-kit/core`'s `ToolRuntime`. */
export function createMcpServer(
  options: McpServerBridgeOptions,
  channel: "mcp-stdio" | "mcp-http",
): McpServer {
  const mode = options.mode ?? "adaptive";
  const threshold = options.adaptiveThreshold ?? DEFAULT_ADAPTIVE_THRESHOLD;

  // Register tool capabilities & handlers on `mcpServer.server` directly (rather than passing
  // `capabilities.tools` to `McpServer`) so dynamic per-account catalogs stay in full control.
  const mcpServer = new McpServer(
    { name: options.name, version: options.version },
    options.instructions ? { instructions: options.instructions } : undefined,
  );
  mcpServer.server.registerCapabilities({
    tools: { listChanged: true },
  });

  // Per-server mappings refreshed on tools/list
  let mcpToCanonical = new Map<string, string>();
  let exposedAsMeta = mode === "meta";

  const resolveAuth = (authInfo?: AuthInfo): AuthResolver | undefined =>
    (authInfo ? authResolvers.get(authInfo) : undefined) ?? options.auth;

  mcpServer.server.setRequestHandler(ListToolsRequestSchema, async (_req, extra) => {
    const { tools } = await options.runtime.listTools(resolveAuth(extra.authInfo), {
      signal: extra.signal,
    });

    const maps = buildMcpNameMaps(tools);
    mcpToCanonical = maps.mcpToCanonical;

    const useMeta = mode === "meta" || (mode === "adaptive" && tools.length > threshold);
    exposedAsMeta = useMeta;
    if (useMeta) {
      return { tools: buildMetaTools(tools.length) };
    }

    return {
      tools: tools.map((tool) =>
        descriptorToMcpTool(tool, maps.canonicalToMcp.get(tool.name) ?? toMcpToolName(tool.name)),
      ),
    };
  });

  mcpServer.server.setRequestHandler(
    CallToolRequestSchema,
    async (req, extra): Promise<CallToolResult> => {
      try {
        const requestedName = req.params.name;
        if (req.params.arguments !== undefined && !isPlainRecord(req.params.arguments)) {
          throw new ValidationError({
            subtype: "invalid_argument",
            message: "MCP tool arguments must be a JSON object",
          });
        }
        const rawArgs = req.params.arguments ?? {};
        const auth = resolveAuth(extra.authInfo);

        // Only intercept meta-tools when operating in meta mode (or adaptive mode above threshold),
        // so direct-mode business tools named `search.tools` / `describe.tool` / `invoke.tool` are never hijacked.
        const isMetaCall =
          requestedName === META_TOOL_SEARCH ||
          requestedName === META_TOOL_DESCRIBE ||
          requestedName === META_TOOL_INVOKE;

        if (isMetaCall) {
          let shouldHandleAsMeta = mode === "meta" || exposedAsMeta;
          if (!shouldHandleAsMeta && mode === "adaptive") {
            const { tools } = await options.runtime.listTools(auth, { signal: extra.signal });
            shouldHandleAsMeta = tools.length > threshold;
            exposedAsMeta = shouldHandleAsMeta;
          }
          if (shouldHandleAsMeta) {
            if (requestedName === META_TOOL_SEARCH) {
              return await handleMetaSearch(options.runtime, rawArgs, auth, extra.signal);
            }
            if (requestedName === META_TOOL_DESCRIBE) {
              return await handleMetaDescribe(options.runtime, rawArgs, auth, extra.signal);
            }
            return await handleMetaInvoke(options.runtime, rawArgs, auth, channel, extra.signal);
          }
        }

        // Direct tool invocation: resolve MCP name back to canonical tool name & descriptor in one pass.
        const listed = await options.runtime.listTools(auth, { signal: extra.signal });
        const maps = buildMcpNameMaps(listed.tools);
        mcpToCanonical = maps.mcpToCanonical;
        const canonical = mcpToCanonical.get(requestedName) ?? requestedName;
        const descriptor = listed.tools.find((t) => t.name === canonical);

        const { cleanInput, dryRun, confirmed, idempotencyKey } = extractControlArgs(
          rawArgs,
          descriptor,
        );
        const result = await options.runtime.invoke({
          tool: canonical,
          ...(descriptor ? { descriptor, catalogVersion: listed.version } : {}),
          input: cleanInput,
          auth,
          channel,
          dryRun,
          confirmed,
          idempotencyKey,
          signal: extra.signal,
        });

        return formatInvokeResult(result);
      } catch (error) {
        return errorResult(serializeError(toAiKitError(error)));
      }
    },
  );

  return mcpServer;
}

async function handleMetaSearch(
  runtime: ToolRuntime,
  args: Record<string, unknown>,
  auth: AuthResolver | undefined,
  signal: AbortSignal | undefined,
): Promise<CallToolResult> {
  const query = typeof args.query === "string" ? args.query : "";
  const group = typeof args.group === "string" ? args.group.trim() : "";
  const refresh = args.refresh === true;

  const listed = await runtime.listTools(auth, { refresh, signal });
  let matched = query ? filterToolsByQuery(listed.tools, query) : listed.tools;
  if (group) {
    matched = matched.filter((t) => t.group === group);
  }

  return okResult({
    ok: true,
    tool: META_TOOL_SEARCH,
    data: matched.map((t) => ({
      name: t.name,
      ...(t.group ? { group: t.group } : {}),
      mode: t.policy.mode,
      description: t.description,
    })),
    meta: {
      count: matched.length,
      catalogVersion: listed.version,
    },
  });
}

async function handleMetaDescribe(
  runtime: ToolRuntime,
  args: Record<string, unknown>,
  auth: AuthResolver | undefined,
  signal: AbortSignal | undefined,
): Promise<CallToolResult> {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const refresh = args.refresh === true;
  if (!name) {
    throw new ValidationError({
      subtype: "missing_required",
      message: "`name` is required for describe_tool",
      details: { param: "name" },
    });
  }
  const tool = await runtime.describeTool(name, auth, { refresh, signal });
  if (!tool) {
    return errorResult(
      serializeError(
        new ApiError({
          subtype: "tool_not_found",
          code: 404,
          message: `Unknown or unavailable tool "${name}"`,
          hint: "Call search_tools with refresh: true to inspect currently enabled tools",
        }),
      ),
    );
  }
  return okResult({
    ok: true,
    tool: META_TOOL_DESCRIBE,
    data: tool,
  });
}

async function handleMetaInvoke(
  runtime: ToolRuntime,
  args: Record<string, unknown>,
  auth: AuthResolver | undefined,
  channel: "mcp-stdio" | "mcp-http",
  signal: AbortSignal | undefined,
): Promise<CallToolResult> {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) {
    throw new ValidationError({
      subtype: "missing_required",
      message: "`name` is required for invoke_tool",
      details: { param: "name" },
    });
  }
  if (args.input !== undefined && !isPlainRecord(args.input)) {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: "`input` for invoke_tool must be a JSON object",
      details: { param: "input" },
    });
  }
  if (args.idempotencyKey !== undefined && typeof args.idempotencyKey !== "string") {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: "`idempotencyKey` must be a string",
      details: { param: "idempotencyKey" },
    });
  }
  const result = await runtime.invoke({
    tool: name,
    input: args.input ?? {},
    auth,
    channel,
    dryRun: args.dryRun === true,
    confirmed: args.confirmed === true,
    idempotencyKey: args.idempotencyKey,
    signal,
  });
  return formatInvokeResult(result);
}

function formatInvokeResult(result: Awaited<ReturnType<ToolRuntime["invoke"]>>): CallToolResult {
  if (!result.ok) {
    return errorResult(serializeError(result.error));
  }
  const payload: Record<string, unknown> = {
    ok: true,
    tool: result.tool,
    data: result.data,
    ...(result.meta ? { meta: result.meta } : {}),
  };
  return okResult(payload);
}

function okResult(structured: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

function errorResult(error: unknown): CallToolResult {
  const payload = { ok: false, error };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function descriptorToMcpTool(tool: ToolDescriptor, mcpName: string): McpTool {
  const baseSchema = cloneObjectSchema(tool.inputSchema);
  const props = { ...(baseSchema.properties as Record<string, unknown>) };

  if (tool.policy.mode === "write") {
    if (tool.policy.dryRun) {
      props._dryRun = { type: "boolean", description: "Preview without mutating state" };
    }
    if (tool.policy.confirmation === "required") {
      props._confirm = {
        type: "boolean",
        description: "Set true only after explicit user confirmation for this write operation",
      };
    }
    if (tool.policy.idempotency) {
      props._idempotencyKey = {
        type: "string",
        description: "Caller-owned idempotency key reused across retries",
      };
    }
  }

  return {
    name: mcpName,
    description: tool.usageHint ? `${tool.description}\n${tool.usageHint}` : tool.description,
    inputSchema: {
      ...baseSchema,
      type: "object",
      properties: props,
    } as McpTool["inputSchema"],
    annotations: {
      readOnlyHint: tool.policy.mode === "read",
      destructiveHint: tool.policy.mode === "write" && tool.policy.confirmation === "required",
      idempotentHint:
        tool.policy.mode === "read" ||
        (tool.policy.mode === "write" && Boolean(tool.policy.idempotency)),
      openWorldHint: tool.source === "remote",
    },
  };
}

function buildMetaTools(totalCount: number): McpTool[] {
  return [
    {
      name: META_TOOL_SEARCH,
      description: `Search among ${totalCount} dynamically enabled tools for the current account. Call this first to find relevant tool names.`,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords to filter tools by name/description" },
          group: { type: "string", description: "Optional business domain group filter" },
          refresh: { type: "boolean", description: "Force refresh tool catalog from gateway" },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: META_TOOL_DESCRIBE,
      description:
        "Return the complete JSON Schema, write policy, examples, and usage hint for a specific tool name.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Canonical tool name returned by search_tools" },
          refresh: { type: "boolean", description: "Force refresh catalog before describing" },
        },
        required: ["name"],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: META_TOOL_INVOKE,
      description:
        "Invoke any enabled tool by canonical name with validated JSON input and write-safety controls.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Canonical tool name" },
          input: { type: "object", description: "Tool arguments matching describe_tool schema" },
          dryRun: {
            type: "boolean",
            description: "Preview write operations without mutating state",
          },
          confirmed: {
            type: "boolean",
            description: "Set true only after user explicitly confirms a high-risk write",
          },
          idempotencyKey: {
            type: "string",
            description: "Caller-owned idempotency key for write operations",
          },
        },
        required: ["name"],
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
  ];
}

function extractControlArgs(
  raw: Record<string, unknown>,
  descriptor?: ToolDescriptor,
): {
  cleanInput: Record<string, unknown>;
  dryRun: boolean;
  confirmed: boolean;
  idempotencyKey?: string;
} {
  const isWrite = descriptor?.policy.mode === "write";
  const cleanInput: Record<string, unknown> = {};
  let dryRun = false;
  let confirmed = false;
  let idempotencyKey: string | undefined;

  for (const [key, value] of Object.entries(raw)) {
    if (isWrite && key === "_dryRun") {
      if (typeof value !== "boolean") {
        throw new ValidationError({
          subtype: "invalid_argument",
          message: "`_dryRun` must be a boolean",
          details: { param: "_dryRun" },
        });
      }
      dryRun = value;
    } else if (isWrite && key === "_confirm") {
      if (typeof value !== "boolean") {
        throw new ValidationError({
          subtype: "invalid_argument",
          message: "`_confirm` must be a boolean",
          details: { param: "_confirm" },
        });
      }
      confirmed = value;
    } else if (isWrite && key === "_idempotencyKey") {
      if (typeof value !== "string") {
        throw new ValidationError({
          subtype: "invalid_argument",
          message: "`_idempotencyKey` must be a string",
          details: { param: "_idempotencyKey" },
        });
      }
      idempotencyKey = value;
    } else {
      cleanInput[key] = value;
    }
  }
  return { cleanInput, dryRun, confirmed, idempotencyKey };
}

function buildMcpNameMaps(tools: readonly ToolDescriptor[]): {
  mcpToCanonical: Map<string, string>;
  canonicalToMcp: Map<string, string>;
} {
  const mcpToCanonical = new Map<string, string>();
  const canonicalToMcp = new Map<string, string>();
  for (const tool of tools) {
    let candidate = toMcpToolName(tool.name);
    if (mcpToCanonical.has(candidate) && mcpToCanonical.get(candidate) !== tool.name) {
      candidate = `${candidate}__${tool.source}`;
    }
    mcpToCanonical.set(candidate, tool.name);
    canonicalToMcp.set(tool.name, candidate);
  }
  return { mcpToCanonical, canonicalToMcp };
}

function cloneObjectSchema(schema: JsonSchema): Record<string, unknown> {
  const props = isPlainRecord(schema.properties) ? schema.properties : {};
  return { ...schema, type: "object", properties: props };
}
