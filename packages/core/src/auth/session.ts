import { randomUUID } from "node:crypto";
import { AuthenticationError, NetworkError, ValidationError } from "../errors/index.js";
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

interface SharedRefresh {
  readonly promise: Promise<AuthIdentity | null>;
  readonly controller: AbortController;
  waiters: number;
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
  const inflightRefresh = new Map<string, SharedRefresh>();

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
      scopes: token.scope ? token.scope.split(/\s+/).filter(Boolean) : [...(options.scopes ?? [])],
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
    if (signal?.aborted) {
      throw new NetworkError({
        subtype: "cancelled",
        message: "Token refresh cancelled",
        retryable: false,
        cause: signal.reason,
      });
    }

    const key = `${failed.sessionId}:${failed.token}`;
    let shared = inflightRefresh.get(key);
    if (shared?.controller.signal.aborted) {
      inflightRefresh.delete(key);
      shared = undefined;
    }

    if (!shared) {
      const controller = new AbortController();
      const promise = (async (): Promise<AuthIdentity | null> => {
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
                  scope: current.scopes.join(" ") || defaultScope,
                  resource: current.resource ?? options.resource,
                  signal: controller.signal,
                });
              } else {
                if (!current.refreshToken) return null;
                nextToken = await client.refreshToken({
                  refreshToken: current.refreshToken,
                  resource: current.resource ?? options.resource,
                  signal: controller.signal,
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
              ...(nextToken.scope ? { scopes: nextToken.scope.split(/\s+/).filter(Boolean) } : {}),
              storedAt: now,
            };
            tx.write(updated);
            return sessionToIdentity(updated);
          },
          { signal: controller.signal },
        );
      })().finally(() => {
        if (inflightRefresh.get(key)?.controller === controller) {
          inflightRefresh.delete(key);
        }
      });

      shared = { promise, controller, waiters: 0 };
      inflightRefresh.set(key, shared);
    }

    shared.waiters++;
    const entry = shared;

    if (!signal) {
      return entry.promise.finally(() => {
        entry.waiters--;
      });
    }

    return new Promise<AuthIdentity | null>((resolve, reject) => {
      let done = false;
      const detach = () => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", onAbort);
        entry.waiters--;
        if (entry.waiters <= 0) {
          if (inflightRefresh.get(key) === entry) {
            inflightRefresh.delete(key);
          }
          entry.controller.abort();
        }
      };
      const onAbort = () => {
        detach();
        reject(
          new NetworkError({
            subtype: "cancelled",
            message: "Token refresh cancelled",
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

  const resolver: AuthResolver = {
    mode: "local",
    required: true,
    async resolve(ctx) {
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

      // Proactively refresh known-expired or soon-to-expire sessions before hitting 401.
      const canRefresh =
        Boolean(session.refreshToken) || session.grantFlow === "client_credentials";
      if (
        skewMs > 0 &&
        canRefresh &&
        session.expiresAt !== undefined &&
        session.expiresAt - Date.now() <= skewMs
      ) {
        const refreshed = await refreshSession(identity, ctx?.signal).catch(() => null);
        if (refreshed) return refreshed;
      }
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
      const identity = await persistToken(token, inferredFlow, loginOpts.signal);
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
        const identity = await persistToken(token, inferredFlow, loginOpts.signal);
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
        await sleepWithSignal(
          Math.min(initialWait, Math.max(0, expiresAt - Date.now())),
          loginOpts.signal,
        );
      }
    }

    while (Date.now() < expiresAt) {
      if (loginOpts.signal?.aborted) {
        throw new NetworkError({
          subtype: "cancelled",
          message: "Device login cancelled",
          retryable: false,
        });
      }
      const polled = await client.pollDeviceToken(deviceCode, loginOpts.signal);
      if (polled.status === "ok") {
        const identity = await persistToken(polled.token, "device", loginOpts.signal);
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
      await sleepWithSignal(Math.min(intervalSec * 1000, remaining), loginOpts.signal);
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

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (!signal) return Bun.sleep(ms);
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(
        new NetworkError({
          subtype: "cancelled",
          message: "Device login cancelled",
          retryable: false,
          cause: signal.reason,
        }),
      );
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new NetworkError({
          subtype: "cancelled",
          message: "Device login cancelled",
          retryable: false,
          cause: signal.reason,
        }),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
