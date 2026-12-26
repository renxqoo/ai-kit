import { DEFAULT_MAX_CONCURRENT_INVOCATIONS } from "@myriosx/toolkit/core/runtime";
import { DEFAULT_MAX_CONCURRENT_REQUESTS } from "@myriosx/toolkit/mcp";

type Environment = Readonly<Record<string, string | undefined>>;
const mib = 1024 * 1024;

export function readConfig(env: Environment, production = env.NODE_ENV === "production") {
  function invalid(key: string): never {
    // Never echo a value. Endpoint strings can contain credentials too.
    throw new Error("Missing or invalid configuration for " + key);
  }
  function integer(key: string, fallback: number, max = Number.MAX_SAFE_INTEGER, min = 1) {
    const raw = env[key] ?? String(fallback);
    const n = Number(raw);
    return /^\d+$/.test(raw) && Number.isSafeInteger(n) && n >= min && n <= max ? n : invalid(key);
  }
  function endpoint(key: string, fallback: string) {
    const raw = env[key] ?? (production ? undefined : fallback);
    if (!raw || raw.trim() !== raw || /[?#]/.test(raw) || !URL.canParse(raw)) invalid(key);
    const url = new URL(raw);
    const local =
      !production &&
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !local) || url.username || url.password) invalid(key);
    return raw;
  }
  const hostname = env.HOST ?? "127.0.0.1";
  const host = hostname.includes(":") ? "[" + hostname + "]" : hostname;
  if (!hostname || /[/\\\s?#@]/.test(hostname) || !URL.canParse("http://" + host)) invalid("HOST");
  const port = integer("PORT", 3000, 65535, production ? 1 : 0);
  const metricsPort =
    env.METRICS_PORT === undefined
      ? undefined
      : integer("METRICS_PORT", 9090, 65535, production ? 1 : 0);
  if (port !== 0 && metricsPort === port) invalid("METRICS_PORT");
  const gatewayUrl = endpoint("AI_KIT_GATEWAY_URL", "http://127.0.0.1:8787");
  const oauthIssuer = endpoint("AI_KIT_OAUTH_ISSUER", gatewayUrl);
  const resourceUrl = endpoint("AI_KIT_MCP_RESOURCE", "http://" + host + ":" + port + "/mcp");
  const introspectionEndpoint = endpoint(
    "AI_KIT_INTROSPECTION_URL",
    oauthIssuer.replace(/\/+$/, "") + "/oauth/introspect",
  );
  const resource = new URL(resourceUrl);
  if (!resource.pathname.endsWith("/mcp")) invalid("AI_KIT_MCP_RESOURCE");
  const clientId = env.AI_KIT_CLIENT_ID,
    clientSecret = env.AI_KIT_CLIENT_SECRET;
  if (production || clientId !== undefined || clientSecret !== undefined) {
    if (!clientId?.trim()) invalid("AI_KIT_CLIENT_ID");
    if (!clientSecret?.trim()) invalid("AI_KIT_CLIENT_SECRET");
  }
  const stateful = env.AI_KIT_MCP_STATEFUL ?? "false";
  if (!["true", "false"].includes(stateful)) invalid("AI_KIT_MCP_STATEFUL");
  return {
    hostname,
    port,
    metricsPort,
    gatewayUrl,
    oauthIssuer,
    resourceUrl,
    introspectionEndpoint,
    clientId,
    clientSecret,
    name: env.AI_KIT_APP_NAME?.trim() || "company-mcp",
    runtime: {
      maxConcurrentInvocations: integer(
        "AI_KIT_MAX_CONCURRENT_INVOCATIONS",
        DEFAULT_MAX_CONCURRENT_INVOCATIONS,
      ),
      maxInputBytes: integer("AI_KIT_MAX_INPUT_BYTES", 24 * mib),
      maxRequestBytes: integer("AI_KIT_MAX_REQUEST_BYTES", 256 * mib),
      maxResponseBytes: integer("AI_KIT_MAX_RESPONSE_BYTES", 16 * mib),
      timeoutMs: integer("AI_KIT_TIMEOUT_MS", 30000, 2147483647),
    },
    mcp: {
      stateful: stateful === "true",
      maxRequestBytes: integer("AI_KIT_MCP_MAX_REQUEST_BYTES", 4 * mib),
      maxConcurrentRequests: integer(
        "AI_KIT_MCP_MAX_CONCURRENT_REQUESTS",
        DEFAULT_MAX_CONCURRENT_REQUESTS,
      ),
      maxSessions: integer("AI_KIT_MCP_MAX_SESSIONS", 1000),
      sessionIdleTtlMs: integer("AI_KIT_MCP_SESSION_IDLE_TTL_MS", 1800000),
      ...(production ? { allowedHosts: [resource.host], allowedOrigins: [resource.origin] } : {}),
    },
  };
}
