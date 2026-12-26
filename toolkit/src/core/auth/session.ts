import type { TransactionalStore } from "../store/types.js";
import type { AuthIdentity } from "../tool/types.js";
import type { OAuth21Client, OAuth21ClientOptions } from "./client.js";
import { createLogin } from "./login.js";
import { createSessionResolver } from "./session-resolver.js";
import { createSessionStore } from "./session-store.js";
import type {
  AuthResolver,
  DeviceAuthorizationResponse,
  OAuthGrantFlow,
  StoredOAuthClient,
  StoredOAuthSession,
} from "./types.js";

export interface OAuth21ManagerOptions extends OAuth21ClientOptions {
  /** Key prefix inside `store` so multiple apps/accounts stay isolated. */
  namespace: string;
  store: TransactionalStore;
  scopes?: readonly string[];
  defaultFlow?: OAuthGrantFlow;
  /** Optional pre-injected Bearer token (CI/sandbox override; bypasses stored session). */
  staticBearerToken?: string;
  /** Optional browser opener callback for authorization_code flow. */
  openBrowser?: (url: string) => Promise<void> | void;
  /** Proactively refresh tokens expiring within this window (ms). Defaults to 30_000 (0 disables). */
  proactiveRefreshSkewMs?: number;
  /** Optional override for initial device poll delay (ms); defaults to server `interval * 1000`. */
  deviceInitialPollDelayMs?: number;
}

export interface LoginOptions {
  flow?: OAuthGrantFlow;
  scope?: string;
  /** Device flow split mode: return device_code + verification_uri immediately without polling. */
  noWait?: boolean;
  /** Device flow split mode step 2: resume polling an existing device_code. */
  deviceCode?: string;
  callbackPort?: number;
  signal?: AbortSignal;
  /** Optional per-login browser opener override (falls back to manager `openBrowser`). */
  openBrowser?: (url: string) => Promise<void> | void;
  onDevicePrompt?: (info: DeviceAuthorizationResponse) => void;
  onBrowserUrl?: (url: string) => void;
}

export type LoginResult =
  | {
      status: "authenticated";
      identity: AuthIdentity;
      flow: OAuthGrantFlow;
    }
  | {
      status: "pending_device_authorization";
      device: DeviceAuthorizationResponse;
    };

export interface AuthStatusResult {
  authenticated: boolean;
  source: "static_bearer" | "oauth_session" | "none";
  subject?: string;
  name?: string;
  email?: string;
  scopes?: readonly string[];
  grantFlow?: OAuthGrantFlow;
  expiresAt?: number;
  expired?: boolean;
  clientId?: string;
}

export interface OAuth21Manager {
  readonly client: OAuth21Client;
  readonly resolver: AuthResolver;
  login(options?: LoginOptions): Promise<LoginResult>;
  status(): Promise<AuthStatusResult>;
  logout(signal?: AbortSignal): Promise<{ cleared: boolean; revoked: boolean }>;
  register(options?: {
    initialAccessToken?: string;
    clientName?: string;
    flow?: OAuthGrantFlow;
    redirectUris?: string[];
    signal?: AbortSignal;
  }): Promise<StoredOAuthClient>;
}

/**
 * Local OAuth 2.1 session manager powering CLI and Local stdio MCP.
 * Guarantees safe concurrent 401 refresh via refcounted abort-safe singleflight + transactional store re-read.
 */
export function createOAuth21Manager(options: OAuth21ManagerOptions): OAuth21Manager {
  const state = createSessionStore(options);
  const { client, sessionKey, clientKey, ensureClientLoaded } = state;
  const login = createLogin(options, state);
  const resolver = createSessionResolver(options, state);
  const defaultScope = options.scopes?.join(" ");
  const defaultFlow = options.defaultFlow ?? "authorization_code";
  async function status(): Promise<AuthStatusResult> {
    await ensureClientLoaded();
    if (options.staticBearerToken) {
      return {
        authenticated: true,
        source: "static_bearer",
        subject: "static-bearer",
        scopes: options.scopes,
        ...(client.clientId ? { clientId: client.clientId } : {}),
      };
    }
    const session = await options.store.get<StoredOAuthSession>(sessionKey);
    if (!session) {
      return {
        authenticated: false,
        source: "none",
        ...(client.clientId ? { clientId: client.clientId } : {}),
      };
    }
    return {
      authenticated: true,
      source: "oauth_session",
      subject: session.user?.subject ?? session.sessionId,
      ...(session.user?.name ? { name: session.user.name } : {}),
      ...(session.user?.email ? { email: session.user.email } : {}),
      scopes: session.scopes,
      grantFlow: session.grantFlow,
      ...(session.expiresAt !== undefined
        ? { expiresAt: session.expiresAt, expired: Date.now() >= session.expiresAt }
        : {}),
      ...(client.clientId ? { clientId: client.clientId } : {}),
    };
  }

  async function logout(signal?: AbortSignal): Promise<{ cleared: boolean; revoked: boolean }> {
    await ensureClientLoaded();
    const removed = await options.store.transact<StoredOAuthSession | null, StoredOAuthSession>(
      sessionKey,
      (tx) => {
        const existing = tx.read();
        if (existing) tx.clear();
        return existing;
      },
      { signal },
    );
    if (!removed) return { cleared: false, revoked: false };

    const calls: Promise<boolean>[] = [];
    if (removed.refreshToken) {
      calls.push(client.revokeToken(removed.refreshToken, "refresh_token", signal));
    }
    calls.push(client.revokeToken(removed.accessToken, "access_token", signal));

    const results = await Promise.allSettled(calls);
    const revoked = results.some((r) => r.status === "fulfilled" && r.value === true);
    return { cleared: true, revoked };
  }

  async function register(req?: {
    initialAccessToken?: string;
    clientName?: string;
    flow?: OAuthGrantFlow;
    redirectUris?: string[];
    signal?: AbortSignal;
  }): Promise<StoredOAuthClient> {
    const flow = req?.flow ?? defaultFlow;
    const grantTypes =
      flow === "device"
        ? ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"]
        : flow === "authorization_code"
          ? ["authorization_code", "refresh_token"]
          : ["client_credentials"];
    // RFC 7591 §2: response_types defaults to ["code"] if omitted; explicitly pass [] for non-code flows.
    const responseTypes = flow === "authorization_code" ? ["code"] : [];

    const res = await client.registerClient(
      {
        initialAccessToken: req?.initialAccessToken,
        metadata: {
          client_name: req?.clientName ?? options.namespace,
          grant_types: grantTypes,
          response_types: responseTypes,
          ...(req?.redirectUris ? { redirect_uris: req.redirectUris } : {}),
          ...(defaultScope ? { scope: defaultScope } : {}),
          token_endpoint_auth_method:
            flow === "client_credentials" ? "client_secret_basic" : "none",
        },
      },
      req?.signal,
    );

    const record: StoredOAuthClient = {
      clientId: res.clientId,
      ...(res.clientSecret ? { clientSecret: res.clientSecret } : {}),
      registeredAt: Date.now(),
    };
    await options.store.set(clientKey, record);
    client.setClientCredentials(record.clientId, record.clientSecret);
    return record;
  }

  return {
    client,
    resolver,
    login,
    status,
    logout,
    register,
  };
}
