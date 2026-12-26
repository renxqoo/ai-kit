import { AuthenticationError, InternalError } from "../errors/index.js";
import { encodeBasicAuth, type FetchLike } from "../http/index.js";
import { EndpointDiscovery } from "./discovery.js";
import { assertSafeOAuthUrl } from "./metadata.js";
import {
  classifyTokenEndpointError,
  defaultMapUserInfo,
  expectNumber,
  expectObject,
  expectString,
  parseTokenResponse,
  toOAuthFailure,
} from "./oauth-response.js";
import { createOAuthTransport, type OAuthTransport } from "./oauth-transport.js";
import type {
  AuthorizationServerMetadata,
  DeviceAuthorizationResponse,
  OAuthEndpoints,
  OAuthTokenResponse,
  OAuthUserProfile,
} from "./types.js";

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

/**
 * Latest OAuth 2.1 protocol client:
 * - RFC 8414 / OIDC Discovery with §3.3 issuer validation & explicit endpoint overrides
 * - PKCE S256 (OAuth 2.1 mandatory), RFC 8628 Device Grant, Client Credentials
 * - RFC 8707 Resource Indicators, RFC 7591 DCR, RFC 7009 Revocation
 */
export class OAuth21Client {
  #clientId: string;
  #clientSecret?: string;
  readonly #endpoints: EndpointDiscovery;
  readonly #fetchJson: OAuthTransport;
  readonly #resource?: string;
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
    this.#fetchJson = createOAuthTransport(options.fetch, options.timeoutMs);
    this.#endpoints = new EndpointDiscovery(options, this.#fetchJson);
    this.#clientId = options.clientId ?? "";
    this.#clientSecret = options.clientSecret;
    this.#resource = options.resource;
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

  resolveEndpoints(signal?: AbortSignal): Promise<OAuthEndpoints> {
    return this.#endpoints.resolveEndpoints(this, signal);
  }

  discover(signal?: AbortSignal): Promise<AuthorizationServerMetadata> {
    return this.#endpoints.discover(signal);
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

    return this.#requestToken(
      endpoints.tokenEndpoint,
      form,
      "token",
      "authorization_code exchange failed",
      params.signal,
    );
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
    if (!response.ok) {
      throw classifyTokenEndpointError(response, body, "device_authorization failed");
    }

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

    return this.#requestToken(
      endpoints.tokenEndpoint,
      form,
      "client_credentials",
      "client_credentials token failed",
      params?.signal,
    );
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

    return this.#requestToken(
      endpoints.tokenEndpoint,
      form,
      "refresh_token",
      "OAuth token refresh failed",
      params.signal,
    );
  }

  async #requestToken(
    url: string,
    form: URLSearchParams,
    endpoint: string,
    failure: string,
    signal?: AbortSignal,
  ) {
    const { response, body } = await this.#postFormJson(url, form, signal);
    if (!response.ok) throw classifyTokenEndpointError(response, body, failure);
    return parseTokenResponse(body, endpoint);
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
}
