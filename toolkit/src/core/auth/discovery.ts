import { ApiError, AuthenticationError, InternalError, NetworkError } from "../errors/index.js";
import { createSingleflight } from "../store/concurrency.js";
import { assertSafeOAuthUrl } from "./metadata.js";
import { expectObject, expectString } from "./oauth-response.js";
import type { OAuthTransport } from "./oauth-transport.js";
import type { AuthorizationServerMetadata, OAuthEndpoints } from "./types.js";

export class EndpointDiscovery {
  #discovered?: AuthorizationServerMetadata;
  readonly #discoverSf = createSingleflight<AuthorizationServerMetadata>(
    "OAuth discovery cancelled",
  );
  readonly #issuer?: string;
  readonly #overrides?: Partial<OAuthEndpoints>;
  readonly #fetchJson: OAuthTransport;

  constructor(
    options: { issuer?: string; endpoints?: Partial<OAuthEndpoints> },
    fetchJson: OAuthTransport,
  ) {
    this.#fetchJson = fetchJson;
    this.#issuer = options.issuer
      ? assertSafeOAuthUrl(options.issuer, "issuer").replace(/\/+$/, "")
      : undefined;
    if (options.endpoints) validateEndpointOverrides(options.endpoints);
    this.#overrides = options.endpoints;
  }

  async resolveEndpoints(
    client: Pick<EndpointDiscovery, "discover">,
    signal?: AbortSignal,
  ): Promise<OAuthEndpoints> {
    if (!this.#issuer) {
      return this.#overrides as OAuthEndpoints;
    }

    if (!this.#discovered) {
      try {
        this.#discovered = await client.discover(signal);
      } catch (error) {
        // Explicit endpoint overrides act as a documented escape hatch when a server lacks
        // `.well-known` metadata, but NEVER suppress active RFC 8414 issuer-mixup or unsafe-URL errors.
        const isSecurityError =
          error instanceof AuthenticationError ||
          (error instanceof InternalError &&
            (error.subtype === "unsafe_oauth_url" || error.subtype === "invalid_oauth_url"));
        if (this.#overrides?.tokenEndpoint && !signal?.aborted && !isSecurityError) {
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
    const issuer = this.#issuer;

    return this.#discoverSf.run(
      issuer,
      async (sharedSignal): Promise<AuthorizationServerMetadata> => {
        const candidates = buildDiscoveryUrls(issuer);
        let lastError: unknown;

        for (const url of candidates) {
          if (sharedSignal.aborted) {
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
              signal: sharedSignal,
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
            if (
              error instanceof AuthenticationError ||
              (error instanceof InternalError &&
                (error.subtype === "unsafe_oauth_url" || error.subtype === "invalid_oauth_url")) ||
              sharedSignal.aborted
            ) {
              throw error;
            }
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
      },
      signal,
    );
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
