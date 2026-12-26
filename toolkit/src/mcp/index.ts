/**
 * @myriosx/toolkit/mcp — Local stdio and Remote Streamable HTTP MCP adapters for @myriosx/toolkit/core.
 */
export * from "./types.js";
export { createMcpServer } from "./bridge.js";
export { META_TOOL_DESCRIBE, META_TOOL_INVOKE, META_TOOL_SEARCH } from "./meta.js";
export { toMcpToolName } from "./direct.js";
export { startStdioMcp } from "./stdio.js";
export type { StdioMcpHandle, StdioMcpOptions } from "./stdio.js";
export { createHttpMcpHandler, DEFAULT_MAX_CONCURRENT_REQUESTS } from "./http.js";
export {
  createMcpClient,
  type McpClient,
  type McpClientOptions,
  type McpRequestOptions,
  type McpTrace,
} from "./client.js";
export { serveMcp, type ServeMcpOptions, type RunningMcpServer } from "./serve.js";
export type { McpResource, McpPrompt, McpContentContext } from "./content.js";
export {
  fromMCP,
  createMcpGateway,
  type McpSource,
  type StaticMcpSource,
  type ImportedMcpTools,
  type McpGateway,
} from "./import.js";
