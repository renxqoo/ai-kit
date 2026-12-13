import type { AuthResolver } from "../core/auth/bearer-entry.js";
import { selectFromCatalog } from "../core/catalog/index.js";
import { ApiError, serializeError, toAiKitError, ValidationError } from "../core/errors/index.js";
import type { ToolRuntime } from "../core/runtime/index.js";
import {
  filterToolsByQuery,
  isPlainRecord,
  schemasAtValue,
  type JsonSchema,
  type TaskProgress,
  type ToolDescriptor,
} from "../core/tool/contract-entry.js";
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
type ToolList = Awaited<ReturnType<ToolRuntime["listTools"]>>;
type RoutedCatalog = { listed: ToolList; refreshed: boolean };

/** Race-free per-request AuthResolver side table keyed by SDK `AuthInfo` object identity. */
const authResolvers = new WeakMap<AuthInfo, AuthResolver>();

export function attachAuthResolver(info: AuthInfo, resolver: AuthResolver): AuthInfo {
  authResolvers.set(info, resolver);
  return info;
}

/** Standard names use dots as separators. Custom names with literal underscores
 * use a disjoint, escaped namespace independent of other enabled tools. */
export function toMcpToolName(canonicalName: string): string {
  if (canonicalName.includes("_") || canonicalName.startsWith(".")) {
    return "__" + canonicalName.replaceAll("_", "_u").replaceAll(".", "_d");
  }
  return canonicalName.replaceAll(".", "_");
}

/** Build a stateless, race-free `McpServer` wired dynamically to `@myriosx/toolkit/core`'s `ToolRuntime`. */
export function createMcpServer(
  options: McpServerBridgeOptions,
  channel: "mcp-stdio" | "mcp-http",
): McpServer {
  const mode = options.mode ?? "adaptive";
  const threshold =
    typeof options.adaptiveThreshold === "number" && Number.isFinite(options.adaptiveThreshold)
      ? Math.max(0, Math.floor(options.adaptiveThreshold))
      : DEFAULT_ADAPTIVE_THRESHOLD;

  // Register tool capabilities & handlers on `mcpServer.server` directly (rather than passing
  // `capabilities.tools` to `McpServer`) so dynamic per-account catalogs stay in full control.
  const mcpServer = new McpServer(
    { name: options.name, version: options.version },
    options.instructions ? { instructions: options.instructions } : undefined,
  );
  mcpServer.server.registerCapabilities({
    tools: { listChanged: true },
  });

  const resolveAuth = (authInfo?: AuthInfo): AuthResolver | undefined =>
    (authInfo ? authResolvers.get(authInfo) : undefined) ?? options.auth;

  mcpServer.server.setRequestHandler(ListToolsRequestSchema, async (_req, extra) => {
    const { tools } = await options.runtime.listTools(resolveAuth(extra.authInfo), {
      signal: extra.signal,
      allowOffline: true,
    });

    const useMeta = mode === "meta" || (mode === "adaptive" && tools.length > threshold);
    if (useMeta) {
      return { tools: buildMetaTools(tools.length) };
    }

    return {
      tools: tools.map((tool) => descriptorToMcpTool(tool, toMcpToolName(tool.name))),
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
        const progressToken = req.params._meta?.progressToken;
        const onProgress =
          progressToken === undefined
            ? undefined
            : ({ progress, state }: TaskProgress) => {
                if (progress === undefined) return;
                void extra
                  .sendNotification({
                    method: "notifications/progress",
                    params: { progressToken, progress, total: 100, message: state },
                  })
                  .catch(() => {});
              };

        const isMetaCall =
          requestedName === META_TOOL_SEARCH ||
          requestedName === META_TOOL_DESCRIBE ||
          requestedName === META_TOOL_INVOKE;

        const dispatchMeta = (snapshot?: RoutedCatalog) =>
          dispatchMetaCall(
            requestedName,
            options.runtime,
            rawArgs,
            auth,
            channel,
            extra.signal,
            onProgress,
            snapshot,
          );

        if (isMetaCall && mode === "meta") return await dispatchMeta();

        // Re-evaluate the adaptive threshold if a cached miss loads a new catalog.
        const { listed, match, refreshed } = await selectFromCatalog(
          (refresh) =>
            options.runtime.listTools(auth, {
              signal: extra.signal,
              refresh,
              allowOffline: !refresh,
            }),
          (tools) => {
            if (isMetaCall && mode === "adaptive" && tools.length > threshold)
              return "meta" as const;
            const dotted = requestedName.includes(".");
            return tools.find(
              (tool) => (dotted ? tool.name : toMcpToolName(tool.name)) === requestedName,
            );
          },
        );
        if (match === "meta") return await dispatchMeta({ listed, refreshed });
        if (!match) {
          throw new ApiError({
            subtype: "tool_not_found",
            code: 404,
            message: `Unknown or unavailable tool "${requestedName}"`,
            hint: "Call tools/list to inspect currently enabled tools",
          });
        }

        const { cleanInput, ...controls } = extractControlArgs(rawArgs, match);
        return formatInvokeResult(
          await options.runtime.invoke({
            tool: match.name,
            descriptor: match,
            catalogVersion: listed.version,
            offlineError: listed.offlineError,
            input: cleanInput,
            auth,
            channel,
            ...controls,
            onProgress,
            signal: extra.signal,
          }),
        );
      } catch (error) {
        return errorResult(serializeError(toAiKitError(error)));
      }
    },
  );

  return mcpServer;
}

function assertOptionalBoolean(value: unknown, param: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: `\`${param}\` must be a boolean`,
      details: { param },
    });
  }
  return value;
}

function assertOptionalString(value: unknown, param: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: `\`${param}\` must be a string`,
      details: { param },
    });
  }
  return value;
}

// The published envelope and the dispatcher must recognize the same fields.
// Silently dropping a direct-mode _dryRun here would turn a preview into a commit.
const META_CONTROLS = {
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
};
const INVOKE_FIELDS = {
  name: { type: "string", description: "Canonical tool name" },
  input: { type: "object", description: "Tool arguments matching describe_tool schema" },
  ...META_CONTROLS,
};

async function dispatchMetaCall(
  method: string,
  runtime: ToolRuntime,
  args: Record<string, unknown>,
  auth: AuthResolver | undefined,
  channel: "mcp-stdio" | "mcp-http",
  signal: AbortSignal | undefined,
  onProgress?: (event: TaskProgress) => void,
  snapshot?: RoutedCatalog,
): Promise<CallToolResult> {
  const search = method === META_TOOL_SEARCH;
  const invoke = method === META_TOOL_INVOKE;
  const refresh = !invoke && assertOptionalBoolean(args.refresh, "refresh");
  const name = search ? "" : (assertOptionalString(args.name, "name") ?? "").trim();
  if (!search && !name) {
    throw new ValidationError({
      subtype: "missing_required",
      message: `\`name\` is required for ${method}`,
      details: { param: "name" },
    });
  }
  if (invoke) {
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(INVOKE_FIELDS, key)) {
        throw new ValidationError({
          subtype: "invalid_argument",
          message:
            "Unknown invoke_tool argument. Put business fields in input and use dryRun for previews.",
          details: { param: key },
        });
      }
    }
  }
  if (invoke && args.input !== undefined && !isPlainRecord(args.input)) {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: "`input` for invoke_tool must be a JSON object",
      details: { param: "input" },
    });
  }
  const controls = invoke
    ? {
        dryRun: assertOptionalBoolean(args.dryRun, "dryRun"),
        confirmed: assertOptionalBoolean(args.confirmed, "confirmed"),
        idempotencyKey: assertOptionalString(args.idempotencyKey, "idempotencyKey"),
      }
    : undefined;

  // Explicit refresh must not silently return a stale or partial list. Adaptive
  // routing may already have fetched an authoritative snapshot for this call.
  if (refresh && snapshot?.listed.offlineError) throw snapshot.listed.offlineError;
  const useSnapshot =
    snapshot && (snapshot.refreshed || !refresh || snapshot.listed.fromCache === false);
  const load = (force: boolean) =>
    runtime.listTools(auth, { refresh: force, signal, allowOffline: !force });
  const initial = useSnapshot ? snapshot.listed : await load(refresh);
  if (search) return formatMetaSearch(initial, args);
  const { listed, match: descriptor } = await selectFromCatalog(
    load,
    (tools) => tools.find((tool) => tool.name === name),
    { initial, refresh: refresh || snapshot?.refreshed },
  );
  if (!descriptor) {
    throw new ApiError({
      subtype: "tool_not_found",
      code: 404,
      message: `Unknown or unavailable tool "${name}"`,
      hint: "Call search_tools with refresh: true to inspect currently enabled tools",
    });
  }
  if (!invoke) return okResult({ ok: true, tool: META_TOOL_DESCRIBE, data: descriptor });
  return formatInvokeResult(
    await runtime.invoke({
      tool: name,
      descriptor,
      catalogVersion: listed.version,
      offlineError: listed.offlineError,
      input: isPlainRecord(args.input) ? args.input : {},
      auth,
      channel,
      ...controls,
      onProgress,
      signal,
    }),
  );
}

function formatMetaSearch(listed: ToolList, args: Record<string, unknown>): CallToolResult {
  const verbose = assertOptionalBoolean(args.verbose, "verbose");
  const query = assertOptionalString(args.query, "query") ?? "";
  const group = (assertOptionalString(args.group, "group") ?? "").trim();
  let matched = query ? filterToolsByQuery(listed.tools, query) : listed.tools;
  if (group) {
    matched = matched.filter((t) => t.group === group);
  }

  return okResult({
    ok: true,
    tool: META_TOOL_SEARCH,
    data: verbose
      ? matched
      : matched.map((t) => ({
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

const CONTROL_ARGS = ["_dryRun", "_confirm", "_idempotencyKey"];

// A recursive child must keep referring to the business schema, without controls.
function referencesRoot(root: JsonSchema): boolean {
  const pending = new Set([root]);
  for (const node of pending) {
    for (const schema of schemasAtValue(root, node)) {
      if (schema.$ref === "#") return true;
      if (isPlainRecord(schema.properties)) {
        for (const field of Object.values(schema.properties)) {
          if (isPlainRecord(field)) pending.add(field);
        }
      }
      if (isPlainRecord(schema.additionalProperties)) pending.add(schema.additionalProperties);
      if (isPlainRecord(schema.items)) pending.add(schema.items);
      if (Array.isArray(schema.prefixItems)) {
        for (const item of schema.prefixItems) if (isPlainRecord(item)) pending.add(item);
      }
    }
  }
  return false;
}

// Only follow schemas evaluated against the same object. A property's nested
// children have a separate namespace and cannot collide with top-level controls.
function directArguments(tool: ToolDescriptor) {
  const names = new Set<string>();
  let needsIsolation = false;
  for (const schema of schemasAtValue(tool.inputSchema)) {
    if (isPlainRecord(schema.properties)) {
      for (const key of Object.keys(schema.properties)) names.add(key);
    }
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) if (typeof key === "string") names.add(key);
    }
    // Adding top-level controls does not open a closed schema in a separate
    // $ref or composition branch, even if the controls have distinct names.
    if (
      schema !== tool.inputSchema &&
      (schema.additionalProperties === false ||
        isPlainRecord(schema.additionalProperties) ||
        schema.unevaluatedProperties === false)
    ) {
      needsIsolation = true;
    }
    // Even a declared extra property breaks equality with a whole-object literal.
    for (const literal of [schema.const, ...(Array.isArray(schema.enum) ? schema.enum : [])]) {
      if (!isPlainRecord(literal)) continue;
      needsIsolation = true;
      for (const key of Object.keys(literal)) names.add(key);
    }
  }

  // Keep write controls at the top level. Choose a wrapper name that cannot
  // match any existing business field sent by a formerly flat caller.
  let envelope: string | undefined;
  const policy = tool.policy;
  const publishesControls =
    policy.mode === "write" &&
    (policy.dryRun || policy.idempotency || policy.confirmation === "required");
  if (
    policy.mode === "write" &&
    (CONTROL_ARGS.some((key) => names.has(key)) ||
      (publishesControls && (needsIsolation || referencesRoot(tool.inputSchema))))
  ) {
    envelope = "input";
    while (names.has(envelope)) envelope = "_" + envelope;
  }
  // A Zod object may silently strip an unknown dryRun before the commit handler.
  // Declared business fields keep their meaning. Wrapped calls are already closed.
  const misplaced =
    !envelope && policy.mode === "write"
      ? Object.keys(META_CONTROLS).filter((name) => !names.has(name))
      : [];
  return { envelope, names, misplaced };
}

function descriptorToMcpTool(tool: ToolDescriptor, mcpName: string): McpTool {
  const { envelope: key, misplaced } = directArguments(tool);
  const baseSchema: JsonSchema = key
    ? {
        // A nested schema needs its own resource ID to keep local $refs rooted there.
        properties: {
          [key]: { $id: `urn:ai-kit:input:${mcpName}`, ...tool.inputSchema, type: "object" },
        },
        required: [key],
        additionalProperties: false,
      }
    : tool.inputSchema;
  const props: Record<string, unknown> = isPlainRecord(baseSchema.properties)
    ? { ...baseSchema.properties }
    : {};

  if (tool.policy.mode === "write") {
    if (baseSchema.additionalProperties !== false) {
      for (const field of misplaced) props[field] = false;
    }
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
        (tool.policy.mode === "write" && tool.policy.idempotency === "required"),
      openWorldHint: tool.openWorld ?? tool.source === "remote",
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
          verbose: {
            type: "boolean",
            description: "Include full input schemas, policies, and examples in one search",
          },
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
        properties: INVOKE_FIELDS,
        additionalProperties: false,
        required: ["name"],
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
  ];
}

function extractControlArgs(
  raw: Record<string, unknown>,
  descriptor: ToolDescriptor,
): {
  cleanInput: Record<string, unknown>;
  dryRun: boolean;
  confirmed: boolean;
  idempotencyKey?: string;
} {
  const { envelope, names, misplaced } = directArguments(descriptor);
  let cleanInput: Record<string, unknown> = Object.create(null);
  let dryRun = false;
  let confirmed = false;
  let idempotencyKey: string | undefined;

  for (const [key, value] of Object.entries(raw)) {
    if (misplaced.includes(key)) {
      throw new ValidationError({
        subtype: "invalid_argument",
        message:
          "Use the direct write controls advertised by tools/list, such as _dryRun for previews.",
        details: { param: key },
      });
    }
    if (!envelope && (names.has(key) || (descriptor.policy.mode === "read" && key !== "_dryRun"))) {
      cleanInput[key] = value;
    } else if (key === "_dryRun") {
      dryRun = assertOptionalBoolean(value, "_dryRun");
    } else if (key === "_confirm") {
      confirmed = assertOptionalBoolean(value, "_confirm");
    } else if (key === "_idempotencyKey") {
      idempotencyKey = assertOptionalString(value, "_idempotencyKey");
    } else {
      cleanInput[key] = value;
    }
  }
  if (envelope) {
    const input = cleanInput[envelope];
    if (!isPlainRecord(input) || Object.keys(cleanInput).length !== 1) {
      throw new ValidationError({
        subtype: "invalid_argument",
        message: `Place business fields inside "${envelope}" and write controls at the top level`,
        details: { param: envelope },
      });
    }
    cleanInput = input;
  }
  return { cleanInput, dryRun, confirmed, idempotencyKey };
}
