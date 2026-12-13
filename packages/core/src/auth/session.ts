import { createHash, randomUUID } from "node:crypto";
import { AuthenticationError, NetworkError, ValidationError } from "../errors/index.js";
import { createSingleflight, makeCancelledError, sleepAbortable } from "../store/concurrency.js";
import type { TransactionalStore } from "../store/types.js";
import type { AuthIdentity } from "../tool/types.js";
import { startLoopbackCallbackServer } from "./callback-server.js";
import { OAuth21Client, type OAuth21ClientOptions } from "./client.js";
import { computeCodeChallenge, generateCodeVerifier, generateState } from "./pkce.js";
import type {
  AuthResolver,
  DeviceAuthorizationResponse,
  OAuthGrantFlow,
  OAuthTokenResponse,
  StoredOAuthClient,
  StoredOAuthSession,
} from "./types.js";

const DEFAULT_EXPIRY_SKEW_MS = 30_000;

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
  const sessionKey = `oauth:session:${options.namespace}`;
  const clientKey = `oauth:client:${options.namespace}`;
  const defaultScope = options.scopes?.join(" ");
  const defaultFlow = options.defaultFlow ?? "authorization_code";
  const skewMs = options.proactiveRefreshSkewMs ?? DEFAULT_EXPIRY_SKEW_MS;
  const client = new OAuth21Client(options);
  const refreshSf = createSingleflight<AuthIdentity | null>("Token refresh cancelled");

  // The second half of a device login can run in another process. Keep only the
  // requested scope and expiry, indexed by a digest so simultaneous logins coexist.
  type PendingScope = { scope: string; expiresAt: number };
  async function updateDeviceScopes(code: string, signal?: AbortSignal, add?: PendingScope) {
    const key = createHash("sha256").update(code).digest("hex");
    return options.store.transact<string | undefined, Record<string, PendingScope>>(
      `oauth:device-scopes:${options.namespace}`,
      (tx) => {
        const records = tx.read() ?? {};
        const now = Date.now();
        for (const [id, record] of Object.entries(records)) {
          if (record.expiresAt <= now) delete records[id];
        }
        const prior = records[key]?.scope;
        if (add) records[key] = add;
        else delete records[key];
        if (Object.keys(records).length) tx.write(records);
        else tx.clear();
        return prior;
      },
      { signal },
    );
  }

  async function ensureClientLoaded(): Promise<void> {
    if (client.clientId) return;
    const saved = await options.store.get<StoredOAuthClient>(clientKey);
    if (saved?.clientId) {
      client.setClientCredentials(saved.clientId, saved.clientSecret);
    }
  }

  async function persistToken(
    token: OAuthTokenResponse,
    flow: OAuthGrantFlow,
    requestedScope: string | undefined,
    signal?: AbortSignal,
  ): Promise<AuthIdentity> {
    let profile = null;
    if (flow !== "client_credentials") {
      try {
        profile = await client.fetchUserInfo(token.access_token, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        profile = null;
      }
    }
    if (signal?.aborted) {
      throw new NetworkError({
        subtype: "cancelled",
        message: "OAuth login cancelled before persisting session",
        retryable: false,
      });
    }

    const now = Date.now();
    const session: StoredOAuthSession = {
      sessionId: randomUUID(),
      accessToken: token.access_token,
      ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
      ...(typeof token.expires_in === "number" ? { expiresAt: now + token.expires_in * 1000 } : {}),
      scopes: (token.scope ?? requestedScope ?? "").split(/\s+/).filter(Boolean),
      grantFlow: flow,
      ...(options.resource ? { resource: options.resource } : {}),
      ...(profile && profile.subject
        ? {
            user: {
              subject: profile.subject,
              ...(profile.name ? { name: profile.name } : {}),
              ...(profile.email ? { email: profile.email } : {}),
            },
          }
        : {}),
      storedAt: now,
    };

    await options.store.set(sessionKey, session);
    return sessionToIdentity(session);
  }

  /**
   * Refcounted singleflight refresh:
   * - Multiple concurrent callers share ONE token refresh + store transaction.
   * - If one caller cancels its AbortSignal, other waiters keep running unaffected;
   *   the shared upstream call aborts only when ALL waiters have cancelled.
   */
  async function refreshSession(
    failed: AuthIdentity,
    signal?: AbortSignal,
  ): Promise<AuthIdentity | null> {
    if (!failed.sessionId) return null;
    const key = `${failed.sessionId}:${failed.token}`;

    return refreshSf.run(
      key,
      async (sharedSignal): Promise<AuthIdentity | null> => {
        await ensureClientLoaded();
        return options.store.transact<AuthIdentity | null, StoredOAuthSession>(
          sessionKey,
          async (tx) => {
            const current = tx.read();
            // Guard: never resurrect a logged-out or switched session.
            if (!current || current.sessionId !== failed.sessionId) return null;

            // Another process/request already rotated the token for this session — reuse it.
            if (current.accessToken !== failed.token) {
              return sessionToIdentity(current);
            }

            let nextToken: OAuthTokenResponse;
            try {
              if (current.grantFlow === "client_credentials") {
                nextToken = await client.requestClientCredentials({
                  scope: current.scopes.join(" "),
                  resource: current.resource ?? options.resource,
                  signal: sharedSignal,
                });
              } else {
                if (!current.refreshToken) return null;
                nextToken = await client.refreshToken({
                  refreshToken: current.refreshToken,
                  resource: current.resource ?? options.resource,
                  signal: sharedSignal,
                });
              }
            } catch (error) {
              if (error instanceof AuthenticationError && !error.retryable) {
                tx.clear();
                return null;
              }
              throw error;
            }

            const now = Date.now();
            const updated: StoredOAuthSession = {
              ...current,
              accessToken: nextToken.access_token,
              ...(nextToken.refresh_token ? { refreshToken: nextToken.refresh_token } : {}),
              ...(typeof nextToken.expires_in === "number"
                ? { expiresAt: now + nextToken.expires_in * 1000 }
                : { expiresAt: undefined }),
              ...(nextToken.scope !== undefined
                ? { scopes: nextToken.scope.split(/\s+/).filter(Boolean) }
                : {}),
              storedAt: now,
            };
            tx.write(updated);
            return sessionToIdentity(updated);
          },
          { signal: sharedSignal },
        );
      },
      signal,
    );
  }

  const resolver: AuthResolver = {
    mode: "local",
    required: true,
    async resolve(ctx) {
      if (ctx?.signal?.aborted) {
        throw makeCancelledError("Authentication resolution cancelled", ctx.signal.reason);
      }
      if (options.staticBearerToken) {
        return {
          subject: "static-bearer",
          token: options.staticBearerToken,
          scopes: options.scopes,
        };
      }
      const session = await options.store.get<StoredOAuthSession>(sessionKey);
      if (!session) return null;
      const identity = sessionToIdentity(session);

      const now = Date.now();
      const isExpired = session.expiresAt !== undefined && session.expiresAt <= now;
      const canRefresh =
        Boolean(session.refreshToken) || session.grantFlow === "client_credentials";
      const shouldRefresh =
        canRefresh &&
        session.expiresAt !== undefined &&
        (isExpired || (skewMs > 0 && session.expiresAt - now <= skewMs));

      if (shouldRefresh) {
        try {
          const refreshed = await refreshSession(identity, ctx?.signal);
          // `null` means the session was revoked/cleared (`invalid_grant`) or logged out — fail closed.
          return refreshed;
        } catch (error) {
          if (
            ctx?.signal?.aborted ||
            (error instanceof NetworkError && error.subtype === "cancelled")
          ) {
            throw error;
          }
          // Transient network/5xx during proactive refresh: keep using token only if it has not yet expired.
          return isExpired ? null : identity;
        }
      }

      // Fail closed on already-expired non-refreshable sessions.
      if (isExpired) return null;
      return identity;
    },
    async refresh(failed, ctx) {
      if (options.staticBearerToken) return null;
      return refreshSession(failed, ctx?.signal);
    },
  };

  async function login(loginOpts: LoginOptions = {}): Promise<LoginResult> {
    await ensureClientLoaded();
    const inferredFlow =
      loginOpts.flow ?? (loginOpts.noWait || loginOpts.deviceCode ? "device" : defaultFlow);
    const scope = loginOpts.scope ?? defaultScope;

    if ((loginOpts.noWait || loginOpts.deviceCode) && inferredFlow !== "device") {
      throw new ValidationError({
        subtype: "invalid_argument",
        message: "Split-flow options (noWait / deviceCode) are only supported for the device flow",
      });
    }
    if (loginOpts.noWait && loginOpts.deviceCode) {
      throw new ValidationError({
        subtype: "invalid_argument",
        message: "noWait and deviceCode cannot be used together",
      });
    }

    if (inferredFlow === "client_credentials") {
      const token = await client.requestClientCredentials({ scope, signal: loginOpts.signal });
      const identity = await persistToken(token, inferredFlow, scope, loginOpts.signal);
      return { status: "authenticated", identity, flow: inferredFlow };
    }

    if (inferredFlow === "authorization_code") {
      if (loginOpts.signal?.aborted) {
        throw new NetworkError({
          subtype: "cancelled",
          message: "OAuth login cancelled",
          retryable: false,
        });
      }
      const verifier = generateCodeVerifier();
      const challenge = computeCodeChallenge(verifier);
      const state = generateState();
      const callback = startLoopbackCallbackServer({
        expectedState: state,
        port: loginOpts.callbackPort,
        signal: loginOpts.signal,
      });
      // Prevent unhandled rejection if buildAuthorizationUrl / openBrowser throws before awaiting callback.wait.
      callback.wait.catch(() => {});

      try {
        const authorizeUrl = await client.buildAuthorizationUrl({
          redirectUri: callback.redirectUri,
          codeChallenge: challenge,
          state,
          scope,
          signal: loginOpts.signal,
        });
        loginOpts.onBrowserUrl?.(authorizeUrl);
        const opener = loginOpts.openBrowser ?? options.openBrowser;
        if (opener) {
          try {
            await opener(authorizeUrl);
          } catch {
            // Best-effort browser launch; the URL has already been emitted via `onBrowserUrl`.
          }
        }
        const { code } = await callback.wait;
        const token = await client.exchangeAuthorizationCode({
          code,
          codeVerifier: verifier,
          redirectUri: callback.redirectUri,
          signal: loginOpts.signal,
        });
        const identity = await persistToken(token, inferredFlow, scope, loginOpts.signal);
        return { status: "authenticated", identity, flow: inferredFlow };
      } finally {
        callback.close();
      }
    }

    // Device Authorization Grant (RFC 8628)
    let deviceCode = loginOpts.deviceCode;
    let intervalSec = 5;
    let expiresAt = Date.now() + 600_000;
    let newlyIssued = false;

    if (!deviceCode) {
      const device = await client.requestDeviceAuthorization({
        scope,
        signal: loginOpts.signal,
      });
      if (loginOpts.noWait) {
        if (scope !== undefined) {
          await updateDeviceScopes(device.device_code, loginOpts.signal, {
            scope,
            expiresAt: Date.now() + device.expires_in * 1000,
          });
        }
        return { status: "pending_device_authorization", device };
      }
      loginOpts.onDevicePrompt?.(device);
      deviceCode = device.device_code;
      intervalSec = Math.max(1, device.interval);
      expiresAt = Date.now() + device.expires_in * 1000;
      newlyIssued = true;
    }

    if (newlyIssued) {
      const initialWait = options.deviceInitialPollDelayMs ?? intervalSec * 1000;
      if (initialWait > 0) {
        await sleepAbortable(
          Math.min(initialWait, Math.max(0, expiresAt - Date.now())),
          loginOpts.signal,
          "Device login cancelled",
        );
      }
    }

    while (Date.now() < expiresAt) {
      if (loginOpts.signal?.aborted) {
        throw makeCancelledError("Device login cancelled", loginOpts.signal.reason);
      }
      const polled = await client.pollDeviceToken(deviceCode, loginOpts.signal);
      if (polled.status === "ok") {
        const original = newlyIssued
          ? undefined
          : await updateDeviceScopes(deviceCode, loginOpts.signal);
        const identity = await persistToken(
          polled.token,
          "device",
          original ?? scope,
          loginOpts.signal,
        );
        return { status: "authenticated", identity, flow: "device" };
      }
      if (polled.status === "slow_down") {
        intervalSec += 5;
      } else if (polled.status === "error") {
        throw new AuthenticationError({
          subtype: polled.code,
          message: `Device authorization failed: ${polled.message}`,
        });
      }
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) break;
      await sleepAbortable(
        Math.min(intervalSec * 1000, remaining),
        loginOpts.signal,
        "Device login cancelled",
      );
    }

    throw new AuthenticationError({
      subtype: "expired_token",
      message: "Device authorization code expired before approval",
    });
  }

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

function sessionToIdentity(session: StoredOAuthSession): AuthIdentity {
  return {
    subject: session.user?.subject ?? session.sessionId,
    token: session.accessToken,
    ...(session.user?.name ? { name: session.user.name } : {}),
    ...(session.user?.email ? { email: session.user.email } : {}),
    scopes: session.scopes,
    ...(session.expiresAt !== undefined ? { expiresAt: session.expiresAt } : {}),
    sessionId: session.sessionId,
  };
}
