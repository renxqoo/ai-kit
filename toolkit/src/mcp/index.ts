/**
 * @myriosx/toolkit/mcp — Local stdio and Remote Streamable HTTP MCP adapters for @myriosx/toolkit/core.
 */
export * from "./types.js";
export {
  createMcpServer,
  META_TOOL_DESCRIBE,
  META_TOOL_INVOKE,
  META_TOOL_SEARCH,
  toMcpToolName,
} from "./bridge.js";
export { startStdioMcp } from "./stdio.js";
export type { StdioMcpHandle, StdioMcpOptions } from "./stdio.js";
export { createHttpMcpHandler } from "./http.js";
