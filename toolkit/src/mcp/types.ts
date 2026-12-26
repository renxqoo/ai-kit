import type { McpResource, McpPrompt } from "./content.js";
import type {
  AuthResolver,
  BearerTokenVerifier,
  ProtectedResourceMetadata,
} from "../core/auth/bearer-entry.js";
import type { ToolRuntime } from "../core/runtime/index.js";
import type { AuthIdentity } from "../core/tool/index.js";

/**
 * Tool exposure mode:
 * - `adaptive` (default): direct tools when <= `adaptiveThreshold` (default 25), else 3 meta-tools.
 * - `direct`: always expose each enabled tool directly in `tools/list`.
 * - `meta`: always expose `search_tools`, `describe_tool`, and `invoke_tool` (O(1) context).
 */
export type McpToolMode = "adaptive" | "direct" | "meta";

export interface McpServerBridgeOptions {
  name: string;
  version: string;
  runtime: ToolRuntime;
  /** Default auth resolver for single-user / stdio mode; overridden per-request in Remote HTTP mode. */
  auth?: AuthResolver;
  mode?: McpToolMode;
  /** Tool count threshold for `adaptive` mode. Defaults to 25. */
  adaptiveThreshold?: number;
  instructions?: string;
  resources?: readonly McpResource[];
  prompts?: readonly McpPrompt[];
}

export interface HttpMcpHandlerOptions extends McpServerBridgeOptions {
  /** MCP endpoint path. Defaults to `/mcp`. */
  mcpPath?: string;
  /** Health check path. Defaults to `/healthz`. */
  healthPath?: string;
  /** Enable stateful MCP sessions (`Mcp-Session-Id` + SSE push for `list_changed`). Default `false` (stateless HA). */
  stateful?: boolean;
  /** Prefer JSON responses over SSE for POST requests. Defaults to `true` in stateless mode. */
  enableJsonResponse?: boolean;
  /** POST body in bytes including the JSON-RPC envelope. Defaults to 4 MiB. */
  maxRequestBytes?: number;
  /** Concurrent POSTs through the end of the response stream. Defaults to 256. */
  maxConcurrentRequests?: number;
  /** Max concurrent stateful sessions before returning 503. Defaults to 1000. */
  maxSessions?: number;
  /** Idle TTL (ms) for stateful sessions before automatic eviction. Defaults to 30 minutes. */
  sessionIdleTtlMs?: number;
  /** Optional Origin allowlist for DNS rebinding protection on Streamable HTTP. */
  allowedOrigins?: string[];
  /** Optional Host allowlist for DNS rebinding protection on Streamable HTTP. */
  allowedHosts?: string[];
  /** Optional RFC 9728 OAuth 2.1 Protected Resource configuration for multi-tenant Remote MCP. */
  oauth?: {
    resource: string;
    authorizationServers: string[];
    scopesSupported?: string[];
    resourceName?: string;
    resourceDocumentation?: string;
    verifyBearer: BearerTokenVerifier;
  };
}

export interface HttpMcpController {
  /** Web-standard fetch handler — pass directly to `Bun.serve({ fetch })`. */
  fetch(request: Request): Promise<Response>;
  /** RFC 9728 metadata document when `oauth` is configured. */
  readonly protectedResourceMetadata?: ProtectedResourceMetadata;
  /** Invalidate catalog cache (all accounts if omitted, or subject-scoped) and notify active sessions. */
  notifyToolsChanged(identity?: AuthIdentity | null): Promise<number>;
  /** Stop accepting MCP requests in both modes and close stateful sessions and timers. */
  close(): Promise<void>;
}
