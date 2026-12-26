import {
  buildWwwAuthenticateHeader,
  createProtectedResourceMetadata,
  createRequestBearerResolver,
  extractBearerToken,
  type AuthResolver,
} from "../core/auth/bearer-entry.js";
import { AiKitError } from "../core/errors/index.js";
import { waitWithSignal } from "../core/store/concurrency.js";
import type { AuthIdentity } from "../core/tool/index.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { bindHttpRequest } from "./bridge.js";
import { jsonErrorResponse } from "./transport.js";
import type { HttpMcpHandlerOptions } from "./types.js";

export function createHttpAccess(options: HttpMcpHandlerOptions, mcpPath: string) {
  const protectedResourceMetadata = options.oauth
    ? createProtectedResourceMetadata({
        resource: options.oauth.resource,
        authorizationServers: options.oauth.authorizationServers,
        scopesSupported: options.oauth.scopesSupported,
        resourceName: options.oauth.resourceName ?? options.name,
        resourceDocumentation: options.oauth.resourceDocumentation,
      })
    : undefined;

  const configuredMetadataUrl = options.oauth
    ? deriveResourceMetadataUrl(options.oauth.resource, mcpPath)
    : undefined;
  const configuredMetadataPath = configuredMetadataUrl
    ? safePathname(configuredMetadataUrl)
    : undefined;

  function validateDnsRebinding(request: Request): Response | null {
    if (options.allowedHosts?.length) {
      const host = request.headers.get("host");
      if (!host || !options.allowedHosts.includes(host)) {
        return jsonErrorResponse(403, {
          type: "authorization",
          subtype: "forbidden_host",
          code: 403,
          message: "Host header is not allowed",
        });
      }
    }
    if (options.allowedOrigins?.length) {
      const origin = request.headers.get("origin");
      if (origin && !options.allowedOrigins.includes(origin)) {
        return jsonErrorResponse(403, {
          type: "authorization",
          subtype: "forbidden_origin",
          code: 403,
          message: "Origin header is not allowed",
        });
      }
    }
    return null;
  }

  function unauthorizedResponse(
    request: Request,
    opts: { missingToken: boolean; reason: string },
  ): Response {
    const metadataUrl =
      configuredMetadataUrl ??
      `${new URL(request.url).origin}/.well-known/oauth-protected-resource${mcpPath === "/" ? "" : mcpPath}`;

    // RFC 6750 §3.1: omit `error` / `error_description` when client supplied no credentials at all.
    const wwwAuth = buildWwwAuthenticateHeader(metadataUrl, {
      scope: options.oauth?.scopesSupported?.join(" "),
      ...(opts.missingToken ? {} : { error: "invalid_token", errorDescription: opts.reason }),
    });

    return jsonErrorResponse(
      401,
      {
        type: "authentication",
        subtype: "unauthenticated",
        code: 401,
        message: opts.reason,
      },
      { "www-authenticate": wwwAuth },
    );
  }

  function buildAuthInfo(
    identity: AuthIdentity | null,
    signal: AbortSignal,
    resolver?: AuthResolver,
  ): AuthInfo {
    const info: AuthInfo = {
      token: identity?.token ?? "",
      clientId: identity?.subject ?? "anonymous",
      scopes: [...(identity?.scopes ?? [])],
      ...(identity?.expiresAt !== undefined
        ? { expiresAt: Math.floor(identity.expiresAt / 1000) }
        : {}),
    };
    return bindHttpRequest(info, signal, resolver);
  }

  async function authenticateRequest(
    request: Request,
    shutdown: AbortSignal,
    clientSignal: AbortSignal,
  ): Promise<
    | { ok: true; identity: AuthIdentity | null; authInfo?: AuthInfo }
    | { ok: false; response: Response }
  > {
    if (!options.oauth) {
      const resolver = options.auth;
      return { ok: true, identity: null, authInfo: buildAuthInfo(null, clientSignal, resolver) };
    }
    const token = extractBearerToken(request);
    if (!token) {
      return {
        ok: false,
        response: unauthorizedResponse(request, {
          missingToken: true,
          reason: "Missing Bearer token",
        }),
      };
    }

    let identity: AuthIdentity | null;
    try {
      const signal = AbortSignal.any([request.signal, shutdown]);
      identity = await waitWithSignal(
        options.oauth.verifyBearer(token, signal),
        signal,
        "Bearer verification cancelled",
      );
    } catch (error) {
      // Transient AS / introspection / JWKS outage must return 503, NEVER 401 invalid_token,
      // and must NOT leak raw internal exception text to unauthenticated callers.
      const retryable = !(error instanceof AiKitError && error.retryable === false);
      return {
        ok: false,
        response: jsonErrorResponse(
          503,
          {
            type: "network",
            subtype: "auth_verifier_unavailable",
            code: 503,
            message: "Authentication verification service temporarily unavailable",
            retryable,
          },
          retryable ? { "retry-after": "5" } : undefined,
        ),
      };
    }

    if (!identity) {
      return {
        ok: false,
        response: unauthorizedResponse(request, {
          missingToken: false,
          reason: "Invalid or expired Bearer token",
        }),
      };
    }

    const resolver = createRequestBearerResolver(identity);
    return {
      ok: true,
      identity,
      authInfo: buildAuthInfo(identity, clientSignal, resolver),
    };
  }

  return {
    protectedResourceMetadata,
    configuredMetadataPath,
    validateDnsRebinding,
    authenticateRequest,
  };
}

function deriveResourceMetadataUrl(resource: string, mcpPath: string): string | undefined {
  try {
    const parsed = new URL(resource);
    const resourcePath = parsed.pathname.replace(/\/+$/, "");
    const suffix = resourcePath || (mcpPath === "/" ? "" : mcpPath);
    return `${parsed.origin}/.well-known/oauth-protected-resource${suffix}`;
  } catch {
    return undefined;
  }
}

function safePathname(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return undefined;
  }
}
