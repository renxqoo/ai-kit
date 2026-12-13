import { InternalError } from "../errors/index.js";
import type { ProtectedResourceMetadata } from "./types.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Build RFC 9728 Protected Resource Metadata JSON for Remote MCP servers. */
export function createProtectedResourceMetadata(options: {
  resource: string;
  authorizationServers: string[];
  scopesSupported?: string[];
  resourceName?: string;
  resourceDocumentation?: string;
}): ProtectedResourceMetadata {
  return {
    resource: options.resource,
    authorization_servers: [...options.authorizationServers],
    bearer_methods_supported: ["header"],
    ...(options.scopesSupported ? { scopes_supported: [...options.scopesSupported] } : {}),
    ...(options.resourceName ? { resource_name: options.resourceName } : {}),
    ...(options.resourceDocumentation
      ? { resource_documentation: options.resourceDocumentation }
      : {}),
  };
}

/** Build standard RFC 9728 / MCP `WWW-Authenticate` header for 401/403 responses. */
export function buildWwwAuthenticateHeader(
  resourceMetadataUrl: string,
  options?: { scope?: string; error?: string; errorDescription?: string },
): string {
  const parts = [`resource_metadata="${escapeHeaderParam(resourceMetadataUrl)}"`];
  if (options?.scope) parts.push(`scope="${escapeHeaderParam(options.scope)}"`);
  if (options?.error) parts.push(`error="${escapeHeaderParam(options.error)}"`);
  if (options?.errorDescription) {
    parts.push(`error_description="${escapeHeaderParam(options.errorDescription)}"`);
  }
  return `Bearer ${parts.join(", ")}`;
}

/** Validate an OAuth endpoint or verification URI: must be `https:` (or loopback `http:` for local dev). */
export function assertSafeOAuthUrl(rawUrl: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new InternalError({
      subtype: "invalid_oauth_url",
      message: `Invalid OAuth URL for ${label}`,
    });
  }
  const isHttps = parsed.protocol === "https:";
  const isLocalHttp = parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  if (!isHttps && !isLocalHttp) {
    throw new InternalError({
      subtype: "unsafe_oauth_url",
      message: `OAuth ${label} must use https (or loopback http for local development)`,
    });
  }
  if (parsed.username || parsed.password) {
    throw new InternalError({
      subtype: "unsafe_oauth_url",
      message: `OAuth ${label} must not embed credentials`,
    });
  }
  return parsed.toString();
}

/** Escape RFC 7230 quoted-string and restrict to printable ASCII (0x20-0x7e) to prevent header injection and non-Latin1 `Headers` crashes. */
function escapeHeaderParam(value: string): string {
  let cleaned = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) cleaned += value[i]!;
  }
  return cleaned.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
