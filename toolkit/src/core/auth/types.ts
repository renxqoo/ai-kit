import type { AuthIdentity } from "../tool/types.js";

/** Context passed when resolving or refreshing credentials for an invocation. */
export interface AuthResolveContext {
  readonly discovery?: boolean;
  readonly tool?: string;
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Clean seam between execution runtime and auth strategy:
 * - CLI / Local MCP supplies a LocalOAuthResolver (disk session + singleflight 401 refresh).
 * - Remote HTTP MCP supplies a RequestBearerResolver (per-request stateless Bearer identity).
 */
export interface AuthResolver {
  readonly mode: "local" | "bearer" | "none";
  readonly required?: boolean;
  resolve(ctx?: AuthResolveContext): Promise<AuthIdentity | null>;
  refresh?(failed: AuthIdentity, ctx?: AuthResolveContext): Promise<AuthIdentity | null>;
}

/** OAuth 2.1 Authorization Server Metadata (RFC 8414 / OIDC Discovery). */
export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint?: string;
  token_endpoint: string;
  device_authorization_endpoint?: string;
  revocation_endpoint?: string;
  registration_endpoint?: string;
  userinfo_endpoint?: string;
  jwks_uri?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
}

/** Explicit endpoint overrides for gateways without .well-known discovery. */
export interface OAuthEndpoints {
  authorizationEndpoint?: string;
  tokenEndpoint: string;
  deviceAuthorizationEndpoint?: string;
  revocationEndpoint?: string;
  registrationEndpoint?: string;
  userInfoEndpoint?: string;
  jwksUri?: string;
}

/** RFC 9728 OAuth 2.0 Protected Resource Metadata advertised by Remote MCP servers. */
export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported?: string[];
  bearer_methods_supported: ["header"];
  resource_name?: string;
  resource_documentation?: string;
}

export type OAuthGrantFlow = "authorization_code" | "device" | "client_credentials";

export interface OAuthTokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

export interface DeviceAuthorizationResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

export interface OAuthUserProfile {
  subject: string;
  name?: string;
  email?: string;
  raw?: Record<string, unknown>;
}

export interface StoredSession {
  sessionId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes: string[];
  user?: {
    subject: string;
    name?: string;
    email?: string;
  };
  storedAt: number;
}

export interface StoredOAuthSession extends StoredSession {
  grantFlow: OAuthGrantFlow;
  resource?: string;
}

export interface StoredOAuthClient {
  clientId: string;
  clientSecret?: string;
  registeredAt: number;
}
