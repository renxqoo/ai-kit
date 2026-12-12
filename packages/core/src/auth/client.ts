import { ApiError, AuthenticationError, InternalError, NetworkError } from "../errors/index.js";
import {
  encodeBasicAuth,
  readBoundedResponseBytes,
  validateTimeoutMs,
  type FetchLike,
} from "../http/client.js";
import type {
  AuthorizationServerMetadata,
  DeviceAuthorizationResponse,
  OAuthEndpoints,
  OAuthTokenResponse,
  OAuthUserProfile,
  ProtectedResourceMetadata,
} from "./types.js";

const MAX_OAUTH_RESPONSE_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface OAuth21ClientOptions {
  /** OAuth 2.1 issuer URL for RFC 8414 / OIDC discovery (e.g. `https://auth.example.com`). */
  issuer?: string;
  /** Explicit endpoint overrides (optional when `issuer` publishes .well-known metadata). */
  endpoints?: Partial<OAuthEndpoints>;
  clientId?: string;
  clientSecret?: string;
  /** Default RFC 8707 resource indicator URI (audience binding). */
  resource?: string;
  timeoutMs?: number;
  fetch?: FetchLike;
  /** Customize user-info claim extraction; defaults to standard OIDC `sub` with `open_id` fallback. */
  mapUserInfo?: (raw: Record<string, unknown>) => OAuthUserProfile;
}

export interface ClientRegistrationRequest {
  /** RFC 7591 initial access token — sent in `Authorization: Bearer` header. */
  initialAccessToken?: string;
  metadata: {
    client_name?: string;
    redirect_uris?: string[];
    grant_types?: string[];
    response_types?: string[];
    scope?: string;
    token_endpoint_auth_method?: string;
    [key: string]: unknown;
  };
}

export interface ClientRegistrationResponse {
  clientId: string;
  clientSecret?: string;
  raw: Record<string, unknown>;
}

export type DevicePollResult =
  | { status: "ok"; token: OAuthTokenResponse }
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "error"; code: string; message: string };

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

interface SharedDiscovery {
  readonly promise: Promise<AuthorizationServerMetadata>;
  readonly controller: AbortController;
  waiters: number;
}

/**
 * Latest OAuth 2.1 protocol client:
 * - RFC 8414 / OIDC Discovery with §3.3 issuer validation & explicit endpoint overrides
 * - PKCE S256 (OAuth 2.1 mandatory), RFC 8628 Device Grant, Client Credentials
 * - RFC 8707 Resource Indicators, RFC 7591 DCR, RFC 7009 Revocation
 */
export class OAuth21Client {
  #clientId: string;
  #clientSecret?: string;
  #discovered?: AuthorizationServerMetadata;
  #discoverInflight?: SharedDiscovery;
  readonly #issuer?: string;
  readonly #overrides?: Partial<OAuthEndpoints>;
  readonly #resource?: string;
  readonly #timeoutMs: number;
  readonly #fetch: FetchLike;
  readonly #mapUserInfo: (raw: Record<string, unknown>) => OAuthUserProfile;

  constructor(options: OAuth21ClientOptions) {
    if (!options.issuer && !options.endpoints?.tokenEndpoint) {
      throw new InternalError({
        subtype: "invalid_oauth_config",
        message: "OAuth21Client requires either `issuer` or explicit `endpoints.tokenEndpoint`",
      });
    }
    if (options.clientSecret && !options.clientId) {
      throw new InternalError({
        subtype: "invalid_oauth_config",
        message: "OAuth21Client requires `clientId` whenever `clientSecret` is provided",
      });
    }
    const timeoutMs = options.timeoutMs ?? 30_000;
    validateTimeoutMs(timeoutMs);

    this.#issuer = options.issuer
      ? assertSafeOAuthUrl(options.issuer, "issuer").replace(/\/+$/, "")
      : undefined;
    if (options.endpoints) validateEndpointOverrides(options.endpoints);
    this.#overrides = options.endpoints;
    this.#clientId = options.clientId ?? "";
    this.#clientSecret = options.clientSecret;
    this.#resource = options.resource;
    this.#timeoutMs = timeoutMs;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#mapUserInfo = options.mapUserInfo ?? defaultMapUserInfo;
  }

  get clientId(): string {
    return this.#clientId;
  }

  setClientCredentials(clientId: string, clientSecret?: string): void {
    if (clientSecret && !clientId) {
      throw new InternalError({
        subtype: "invalid_oauth_config",
        message: "clientId is required when clientSecret is set",
      });
    }
    this.#clientId = clientId;
    this.#clientSecret = clientSecret;
  }

  async resolveEndpoints(signal?: AbortSignal): Promise<OAuthEndpoints> {
    if (!this.#issuer) {
      return this.#overrides as OAuthEndpoints;
    }

    if (!this.#discovered) {
      try {
        this.#discovered = await this.discover(signal);
      } catch (error) {
        // Explicit endpoint overrides act as a documented escape hatch when a server lacks .well-known metadata.
        if (this.#overrides?.tokenEndpoint && !signal?.aborted) {
          return this.#overrides as OAuthEndpoints;
        }
        throw error;
      }
    }

    const tokenEndpoint = this.#overrides?.tokenEndpoint ?? this.#discovered.token_endpoint;
    if (!tokenEndpoint) {
      throw new InternalError({
        subtype: "missing_oauth_endpoint",
        message: "OAuth server metadata is missing `token_endpoint`",
      });
    }

    return {
      tokenEndpoint,
      authorizationEndpoint:
        this.#overrides?.authorizationEndpoint ?? this.#discovered.authorization_endpoint,
      deviceAuthorizationEndpoint:
        this.#overrides?.deviceAuthorizationEndpoint ??
        this.#discovered.device_authorization_endpoint,
      revocationEndpoint:
        this.#overrides?.revocationEndpoint ?? this.#discovered.revocation_endpoint,
      registrationEndpoint:
        this.#overrides?.registrationEndpoint ?? this.#discovered.registration_endpoint,
      userInfoEndpoint: this.#overrides?.userInfoEndpoint ?? this.#discovered.userinfo_endpoint,
      jwksUri: this.#overrides?.jwksUri ?? this.#discovered.jwks_uri,
    };
  }

  async discover(signal?: AbortSignal): Promise<AuthorizationServerMetadata> {
    if (!this.#issuer) {
      throw new InternalError({
        subtype: "missing_issuer",
        message: "Cannot run RFC 8414 discovery without `issuer`",
      });
    }
    if (this.#discovered) return this.#discovered;
    if (signal?.aborted) {
      throw new NetworkError({
        subtype: "cancelled",
        message: "OAuth discovery cancelled",
        retryable: false,
        cause: signal.reason,
      });
    }

    if (this.#discoverInflight?.controller.signal.aborted) {
      this.#discoverInflight = undefined;
    }

    if (!this.#discoverInflight) {
      const issuer = this.#issuer;
      const controller = new AbortController();
      const promise = (async (): Promise<AuthorizationServerMetadata> => {
        const candidates = buildDiscoveryUrls(issuer);
        let lastError: unknown;

        for (const url of candidates) {
          if (controller.signal.aborted) {
            throw new NetworkError({
              subtype: "cancelled",
              message: "OAuth discovery cancelled",
              retryable: false,
            });
          }
          try {
            const { response, body } = await this.#fetchJson(url, {
              method: "GET",
              headers: { accept: "application/json" },
              signal: controller.signal,
            });
            if (!response.ok) {
              lastError = new ApiError({
                subtype: "discovery_failed",
                code: response.status,
                message: `OAuth metadata discovery returned HTTP ${response.status} at ${url}`,
              });
              continue;
            }
            const doc = expectObject(body, "discovery");
            // RFC 8414 §3.3: Returned issuer MUST exactly match the expected issuer (防 AS mix-up).
            const returnedIssuer =
              typeof doc.issuer === "string" ? doc.issuer.replace(/\/+$/, "") : "";
            if (!returnedIssuer || returnedIssuer !== issuer) {
              throw new AuthenticationError({
                subtype: "issuer_mismatch",
                message: `OAuth metadata issuer "${returnedIssuer || "(missing)"}" does not match expected issuer "${issuer}"`,
              });
            }
            const tokenEndpoint = expectString(doc, "token_endpoint", "discovery");
            assertSafeOAuthUrl(tokenEndpoint, "token_endpoint");
            validateOptionalMetadataUrl(doc, "authorization_endpoint");
            validateOptionalMetadataUrl(doc, "device_authorization_endpoint");
            validateOptionalMetadataUrl(doc, "revocation_endpoint");
            validateOptionalMetadataUrl(doc, "registration_endpoint");
            validateOptionalMetadataUrl(doc, "userinfo_endpoint");
            validateOptionalMetadataUrl(doc, "jwks_uri");

            this.#discovered = doc as unknown as AuthorizationServerMetadata;
            return this.#discovered;
          } catch (error) {
            if (error instanceof AuthenticationError || controller.signal.aborted) throw error;
            lastError = error;
          }
        }

        throw lastError instanceof Error
          ? lastError
          : new NetworkError({
              subtype: "discovery_failed",
              message: `Failed to discover OAuth 2.1 metadata from ${issuer}`,
              retryable: true,
            });
      })().finally(() => {
        if (this.#discoverInflight?.controller === controller) {
          this.#discoverInflight = undefined;
        }
      });

      this.#discoverInflight = { promise, controller, waiters: 0 };
    }

    const entry = this.#discoverInflight;
    entry.waiters++;

    if (!signal) {
      return entry.promise.finally(() => {
        entry.waiters--;
      });
    }

    return new Promise<AuthorizationServerMetadata>((resolve, reject) => {
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", onAbort);
        entry.waiters--;
        if (entry.waiters <= 0) {
          if (this.#discoverInflight === entry) {
            this.#discoverInflight = undefined;
          }
          entry.controller.abort();
        }
        reject(
          new NetworkError({
            subtype: "cancelled",
            message: "OAuth discovery cancelled",
            retryable: false,
            cause: signal.reason,
          }),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(
        (val) => {
          if (!done) {
            done = true;
            signal.removeEventListener("abort", onAbort);
            entry.waiters--;
            resolve(val);
          }
        },
        (err) => {
          if (!done) {
            done = true;
            signal.removeEventListener("abort", onAbort);
            entry.waiters--;
            reject(err);
          }
        },
      );
    });
  }

  async buildAuthorizationUrl(params: {
    redirectUri: string;
    codeChallenge: string;
    state: string;
    scope?: string;
    resource?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const endpoints = await this.resolveEndpoints(params.signal);
    if (!endpoints.authorizationEndpoint) {
      throw new InternalError({
        subtype: "missing_oauth_endpoint",
        message: "OAuth server does not advertise an authorization_endpoint",
      });
    }
    if (!this.#clientId) {
      throw new AuthenticationError({
        subtype: "missing_client_id",
        message: "OAuth clientId is required before starting authorization_code login",
      });
    }
    const url = new URL(
      assertSafeOAuthUrl(endpoints.authorizationEndpoint, "authorization_endpoint"),
    );
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.#clientId);
    url.searchParams.set("redirect_uri", params.redirectUri);
    url.searchParams.set("code_challenge", params.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", params.state);
    if (params.scope) url.searchParams.set("scope", params.scope);
    const resource = params.resource ?? this.#resource;
    if (resource) url.searchParams.set("resource", resource);
    return url.toString();
  }

  async exchangeAuthorizationCode(params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    resource?: string;
    signal?: AbortSignal;
  }): Promise<OAuthTokenResponse> {
    const endpoints = await this.resolveEndpoints(params.signal);
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
    });
    const resource = params.resource ?? this.#resource;
    if (resource) form.set("resource", resource);

    const { response, body } = await this.#postFormJson(
      endpoints.tokenEndpoint,
      form,
      params.signal,
    );
    if (!response.ok) throw toOAuthFailure(response, body, "authorization_code exchange failed");
    return parseTokenResponse(body, "token");
  }

  async requestDeviceAuthorization(params?: {
    scope?: string;
    resource?: string;
    signal?: AbortSignal;
  }): Promise<DeviceAuthorizationResponse> {
    const endpoints = await this.resolveEndpoints(params?.signal);
    if (!endpoints.deviceAuthorizationEndpoint) {
      throw new InternalError({
        subtype: "missing_oauth_endpoint",
        message: "OAuth server does not advertise a device_authorization_endpoint",
      });
    }
    const form = new URLSearchParams();
    if (params?.scope) form.set("scope", params.scope);
    const resource = params?.resource ?? this.#resource;
    if (resource) form.set("resource", resource);

    const { response, body } = await this.#postFormJson(
      endpoints.deviceAuthorizationEndpoint,
      form,
      params?.signal,
    );
    if (!response.ok) throw toOAuthFailure(response, body, "device_authorization failed");

    const obj = expectObject(body, "device_authorization");
    const verificationUri = assertSafeOAuthUrl(
      expectString(obj, "verification_uri", "device_authorization"),
      "verification_uri",
    );
    const verificationUriComplete =
      typeof obj.verification_uri_complete === "string"
        ? assertSafeOAuthUrl(obj.verification_uri_complete, "verification_uri_complete")
        : undefined;

    return {
      device_code: expectString(obj, "device_code", "device_authorization"),
      user_code: expectString(obj, "user_code", "device_authorization"),
      verification_uri: verificationUri,
      ...(verificationUriComplete ? { verification_uri_complete: verificationUriComplete } : {}),
      expires_in: expectNumber(obj, "expires_in", "device_authorization"),
      interval:
        obj.interval === undefined ? 5 : expectNumber(obj, "interval", "device_authorization"),
    };
  }

  async pollDeviceToken(deviceCode: string, signal?: AbortSignal): Promise<DevicePollResult> {
    const endpoints = await this.resolveEndpoints(signal);
    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
    });
    if (this.#resource) form.set("resource", this.#resource);

    const { response, body } = await this.#postFormJson(endpoints.tokenEndpoint, form, signal);
    if (response.ok) return { status: "ok", token: parseTokenResponse(body, "device token") };

    // Treat transient throttling/outages as backoff instead of fatally aborting interactive login.
    if (response.status === 429) return { status: "slow_down" };
    if (response.status >= 500) return { status: "pending" };

    const obj = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const code = typeof obj.error === "string" ? obj.error : `http_${response.status}`;
    if (code === "authorization_pending") return { status: "pending" };
    if (code === "slow_down") return { status: "slow_down" };
    const description = typeof obj.error_description === "string" ? obj.error_description : code;
    return { status: "error", code, message: description };
  }

  async requestClientCredentials(params?: {
    scope?: string;
    resource?: string;
    signal?: AbortSignal;
  }): Promise<OAuthTokenResponse> {
    const endpoints = await this.resolveEndpoints(params?.signal);
    const form = new URLSearchParams({ grant_type: "client_credentials" });
    if (params?.scope) form.set("scope", params.scope);
    const resource = params?.resource ?? this.#resource;
    if (resource) form.set("resource", resource);

    const { response, body } = await this.#postFormJson(
      endpoints.tokenEndpoint,
      form,
      params?.signal,
    );
    if (!response.ok) {
      throw classifyTokenEndpointError(response, body, "client_credentials token failed");
    }
    return parseTokenResponse(body, "client_credentials");
  }

  async refreshToken(params: {
    refreshToken: string;
    scope?: string;
    resource?: string;
    signal?: AbortSignal;
  }): Promise<OAuthTokenResponse> {
    const endpoints = await this.resolveEndpoints(params.signal);
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: params.refreshToken,
    });
    if (params.scope) form.set("scope", params.scope);
    const resource = params.resource ?? this.#resource;
    if (resource) form.set("resource", resource);

    const { response, body } = await this.#postFormJson(
      endpoints.tokenEndpoint,
      form,
      params.signal,
    );
    if (!response.ok) {
      throw classifyTokenEndpointError(response, body, "OAuth token refresh failed");
    }
    return parseTokenResponse(body, "refresh_token");
  }

  /** RFC 7009 token revocation. Returns `false` if the AS does not expose a revocation_endpoint. */
  async revokeToken(
    token: string,
    hint: "access_token" | "refresh_token" = "access_token",
    signal?: AbortSignal,
  ): Promise<boolean> {
    const endpoints = await this.resolveEndpoints(signal);
    if (!endpoints.revocationEndpoint) return false;
    const form = new URLSearchParams({ token, token_type_hint: hint });
    const { response, body } = await this.#postFormJson(endpoints.revocationEndpoint, form, signal);
    if (!response.ok) throw toOAuthFailure(response, body, "Token revocation failed");
    return true;
  }

  /** RFC 7591 Dynamic Client Registration (initial access token goes in Authorization Bearer). */
  async registerClient(
    req: ClientRegistrationRequest,
    signal?: AbortSignal,
  ): Promise<ClientRegistrationResponse> {
    const endpoints = await this.resolveEndpoints(signal);
    if (!endpoints.registrationEndpoint) {
      throw new InternalError({
        subtype: "missing_oauth_endpoint",
        message: "OAuth server does not advertise a registration_endpoint",
      });
    }
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (req.initialAccessToken) {
      headers.authorization = `Bearer ${req.initialAccessToken}`;
    }
    const { response, body } = await this.#fetchJson(endpoints.registrationEndpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(req.metadata),
      signal,
    });
    if (!response.ok) throw toOAuthFailure(response, body, "Client registration failed");
    const obj = expectObject(body, "register");
    return {
      clientId: expectString(obj, "client_id", "register"),
      ...(typeof obj.client_secret === "string" && obj.client_secret
        ? { clientSecret: obj.client_secret }
        : {}),
      raw: obj,
    };
  }

  async fetchUserInfo(accessToken: string, signal?: AbortSignal): Promise<OAuthUserProfile | null> {
    const endpoints = await this.resolveEndpoints(signal);
    if (!endpoints.userInfoEndpoint) return null;
    const { response, body } = await this.#fetchJson(endpoints.userInfoEndpoint, {
      method: "GET",
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      signal,
    });
    if (response.status === 401) {
      throw new AuthenticationError({
        subtype: "token_expired",
        code: 401,
        message: "Access token rejected by userinfo endpoint",
        cause: body,
      });
    }
    if (!response.ok) throw toOAuthFailure(response, body, "userinfo request failed");
    return this.#mapUserInfo(expectObject(body, "userinfo"));
  }

  async #postFormJson(
    url: string,
    form: URLSearchParams,
    signal?: AbortSignal,
  ): Promise<{ response: Response; body: unknown }> {
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    };
    if (this.#clientSecret) {
      headers.authorization = encodeBasicAuth(this.#clientId, this.#clientSecret);
    } else if (this.#clientId) {
      form.set("client_id", this.#clientId);
    }

    return this.#fetchJson(url, {
      method: "POST",
      headers,
      body: form.toString(),
      signal,
    });
  }

  /** Executes fetch + bounded body read under ONE unified timeout/cancellation boundary. */
  async #fetchJson(url: string, init: RequestInit): Promise<{ response: Response; body: unknown }> {
    const callerSignal = init.signal ?? undefined;
    if (callerSignal?.aborted) {
      throw new NetworkError({
        subtype: "cancelled",
        message: "OAuth request cancelled",
        retryable: false,
        cause: callerSignal.reason,
      });
    }
    const deadline = AbortSignal.timeout(this.#timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;

    let response: Response;
    let bytes: Uint8Array;
    try {
      response = await this.#fetch(url, { ...init, signal, redirect: "error" });
      bytes = await readBoundedResponseBytes(response, MAX_OAUTH_RESPONSE_BYTES);
    } catch (cause) {
      if (cause instanceof NetworkError) throw cause;
      if (callerSignal?.aborted) {
        throw new NetworkError({
          subtype: "cancelled",
          message: "OAuth request cancelled",
          retryable: false,
          cause,
        });
      }
      throw new NetworkError({
        subtype: deadline.aborted ? "timeout" : "connection_error",
        message: deadline.aborted
          ? `OAuth request timed out (${this.#timeoutMs}ms)`
          : `OAuth network error: ${cause instanceof Error ? cause.message : String(cause)}`,
        retryable: true,
        cause,
      });
    }

    const text = new TextDecoder("utf-8").decode(bytes);
    if (!text) return { response, body: undefined };
    try {
      return { response, body: JSON.parse(text) };
    } catch {
      return { response, body: { raw: text.slice(0, 300) } };
    }
  }
}

function validateEndpointOverrides(endpoints: Partial<OAuthEndpoints>): void {
  if (endpoints.tokenEndpoint) assertSafeOAuthUrl(endpoints.tokenEndpoint, "tokenEndpoint");
  if (endpoints.authorizationEndpoint) {
    assertSafeOAuthUrl(endpoints.authorizationEndpoint, "authorizationEndpoint");
  }
  if (endpoints.deviceAuthorizationEndpoint) {
    assertSafeOAuthUrl(endpoints.deviceAuthorizationEndpoint, "deviceAuthorizationEndpoint");
  }
  if (endpoints.revocationEndpoint) {
    assertSafeOAuthUrl(endpoints.revocationEndpoint, "revocationEndpoint");
  }
  if (endpoints.registrationEndpoint) {
    assertSafeOAuthUrl(endpoints.registrationEndpoint, "registrationEndpoint");
  }
  if (endpoints.userInfoEndpoint)
    assertSafeOAuthUrl(endpoints.userInfoEndpoint, "userInfoEndpoint");
  if (endpoints.jwksUri) assertSafeOAuthUrl(endpoints.jwksUri, "jwksUri");
}

function validateOptionalMetadataUrl(doc: Record<string, unknown>, key: string): void {
  if (typeof doc[key] === "string" && doc[key]) {
    assertSafeOAuthUrl(doc[key], key);
  }
}

/** RFC 8414 §3 path insertion rules + OIDC discovery fallback. */
function buildDiscoveryUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, "");
  const origin = url.origin;
  if (!path) {
    return [
      `${origin}/.well-known/oauth-authorization-server`,
      `${origin}/.well-known/openid-configuration`,
    ];
  }
  return [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}/.well-known/openid-configuration${path}`,
    `${origin}${path}/.well-known/openid-configuration`,
  ];
}

function defaultMapUserInfo(raw: Record<string, unknown>): OAuthUserProfile {
  const subject = readString(raw.sub) ?? readString(raw.open_id) ?? readString(raw.id) ?? "";
  const name =
    readString(raw.name) ?? readString(raw.preferred_username) ?? readString(raw.nickname);
  const email = readString(raw.email);
  return {
    subject,
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
    raw,
  };
}

function parseTokenResponse(body: unknown, endpoint: string): OAuthTokenResponse {
  const obj = expectObject(body, endpoint);
  return {
    access_token: expectString(obj, "access_token", endpoint),
    ...(typeof obj.token_type === "string" ? { token_type: obj.token_type } : {}),
    ...(typeof obj.expires_in === "number" && Number.isFinite(obj.expires_in)
      ? { expires_in: obj.expires_in }
      : {}),
    ...(typeof obj.refresh_token === "string" && obj.refresh_token
      ? { refresh_token: obj.refresh_token }
      : {}),
    ...(typeof obj.scope === "string" ? { scope: obj.scope } : {}),
  };
}

function classifyTokenEndpointError(res: Response, body: unknown, fallback: string): Error {
  if (res.status === 429 || res.status >= 500) {
    return new ApiError({
      subtype: res.status === 429 ? "rate_limited" : "server_error",
      code: res.status,
      retryable: true,
      message: "OAuth token endpoint temporarily unavailable",
      cause: body,
    });
  }
  const errCode = (body as { error?: unknown } | null)?.error;
  if (
    errCode === "invalid_grant" ||
    errCode === "invalid_client" ||
    errCode === "unauthorized_client"
  ) {
    return new AuthenticationError({
      subtype: errCode,
      code: res.status,
      retryable: false,
      message:
        readString((body as { error_description?: unknown } | null)?.error_description) ??
        `OAuth authentication failed (${errCode})`,
      hint: "Please log in again",
      cause: body,
    });
  }
  return toOAuthFailure(res, body, fallback);
}

function toOAuthFailure(res: Response, body: unknown, fallback: string): ApiError {
  const obj = body && typeof body === "object" ? (body as Record<string, unknown>) : undefined;
  const desc = readString(obj?.error_description) ?? readString(obj?.error) ?? fallback;
  return new ApiError({
    subtype: res.status >= 500 ? "server_error" : "oauth_error",
    code: res.status,
    retryable: res.status === 429 || res.status >= 500,
    message: desc,
    cause: body,
  });
}

function expectObject(body: unknown, endpoint: string): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new InternalError({
      subtype: "contract_violation",
      message: `OAuth ${endpoint} response must be a JSON object`,
      cause: body,
    });
  }
  return body as Record<string, unknown>;
}

function expectString(obj: Record<string, unknown>, key: string, endpoint: string): string {
  const val = obj[key];
  if (typeof val !== "string" || !val) {
    throw new InternalError({
      subtype: "contract_violation",
      message: `OAuth ${endpoint} response missing string field "${key}"`,
    });
  }
  return val;
}

function expectNumber(obj: Record<string, unknown>, key: string, endpoint: string): number {
  const val = obj[key];
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new InternalError({
      subtype: "contract_violation",
      message: `OAuth ${endpoint} response missing finite number field "${key}"`,
    });
  }
  return val;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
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
