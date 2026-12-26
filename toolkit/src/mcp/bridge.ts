import { registerContent } from "./content.js";
import type { AuthResolver } from "../core/auth/bearer-entry.js";
import { selectFromCatalog } from "../core/catalog/index.js";
import { toAiKitError, ValidationError } from "../core/errors/index.js";
import { isPlainRecord, type TaskProgress } from "../core/tool/contract-entry.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import {
  errorResult,
  formatInvokeResult,
  unavailableTool,
  type Dispatch,
  type ToolList,
} from "./call.js";
import { descriptorToMcpTool, extractControlArgs, toMcpToolName } from "./direct.js";
import { buildMetaTools, dispatchMetaCall, isMetaTool, META_TOOL_SEARCH } from "./meta.js";
import { invalidSearchCursor, isSearchCursor } from "./search.js";
import type { McpServerBridgeOptions, McpToolMode } from "./types.js";

const DEFAULT_ADAPTIVE_THRESHOLD = 25;

// The SDK preserves authInfo identity for each message, even on a shared session.
const requests = new WeakMap<AuthInfo, { resolver?: AuthResolver; signal: AbortSignal }>();
export function bindHttpRequest(info: AuthInfo, signal: AbortSignal, resolver?: AuthResolver) {
  requests.set(info, { resolver, signal });
  return info;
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
  const usesMeta = (tools: ToolList["tools"]) =>
    mode === "meta" || (mode === "adaptive" && tools.length > threshold);

  // Register tool capabilities & handlers on `mcpServer.server` directly (rather than passing
  // `capabilities.tools` to `McpServer`) so dynamic per-account catalogs stay in full control.
  const mcpServer = new McpServer(
    { name: options.name, version: options.version },
    options.instructions ? { instructions: options.instructions } : undefined,
  );
  mcpServer.server.registerCapabilities({
    tools: { listChanged: true },
  });

  function requestContext(extra: { authInfo?: AuthInfo; signal: AbortSignal }) {
    const http = extra.authInfo && requests.get(extra.authInfo);
    return {
      auth: http?.resolver ?? options.auth,
      signal: http ? AbortSignal.any([extra.signal, http.signal]) : extra.signal,
    };
  }

  registerContent(mcpServer.server, options, requestContext);

  mcpServer.server.setRequestHandler(ListToolsRequestSchema, async (_req, extra) => {
    const { auth, signal } = requestContext(extra);
    const { tools } = await options.runtime.listTools(auth, {
      signal,
      allowOffline: true,
    });

    if (usesMeta(tools)) {
      return { tools: buildMetaTools(tools.length) };
    }

    return {
      tools: tools.map(descriptorToMcpTool),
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
        const { auth, signal } = requestContext(extra);
        const trace = req.params._meta?.["ai-kit/traceId"];
        const traceId =
          typeof trace === "string" && /^[a-zA-Z0-9._:-]{1,128}$/.test(trace) ? trace : undefined;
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

        // Both protocols must invoke the descriptor from the same listing and
        // carry the same request identity, cancellation and progress callbacks.
        const dispatch: Dispatch = {
          usesMeta,
          load: (refresh) =>
            options.runtime.listTools(auth, { signal, refresh, allowOffline: !refresh }),
          async invoke(listed, descriptor, args) {
            const result = await options.runtime.invoke({
              tool: descriptor.name,
              descriptor,
              catalogVersion: listed.version,
              offlineError: listed.offlineError,
              auth,
              channel,
              signal,
              traceId,
              onProgress,
              ...args,
            });
            return formatInvokeResult(result);
          },
        };

        return await routeCall(mode, requestedName, rawArgs, dispatch);
      } catch (error) {
        return errorResult(toAiKitError(error));
      }
    },
  );

  return mcpServer;
}

async function routeCall(
  mode: McpToolMode,
  name: string,
  args: Record<string, unknown>,
  dispatch: Dispatch,
): Promise<CallToolResult> {
  const meta = isMetaTool(name);
  if (mode === "meta") {
    if (!meta) throw unavailableTool(name);
    return dispatchMetaCall(name, args, dispatch);
  }

  // A previous meta page may outlive adaptive mode. Never dispatch its
  // continuation to a business tool named search.tools.
  const continuingSearch =
    mode === "adaptive" && name === META_TOOL_SEARCH && isSearchCursor(args.cursor);
  // Re-evaluate the adaptive threshold if a cached miss loads a new catalog.
  const { listed, match, refreshed } = await selectFromCatalog(dispatch.load, (tools) => {
    if (dispatch.usesMeta(tools)) return meta ? name : null;
    if (continuingSearch) return null;
    return tools.find((tool) => toMcpToolName(tool.name) === name);
  });
  if (typeof match === "string")
    return dispatchMetaCall(match, args, dispatch, { listed, refreshed });
  if (continuingSearch) throw invalidSearchCursor();
  if (!match) throw unavailableTool(name);
  return dispatch.invoke(listed, match, extractControlArgs(args, match));
}
