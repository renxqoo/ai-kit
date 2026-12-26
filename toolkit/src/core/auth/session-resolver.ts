import { AuthenticationError, NetworkError } from "../errors/index.js";
import { createSingleflight, makeCancelledError } from "../store/concurrency.js";
import type { AuthIdentity } from "../tool/types.js";
import type { OAuth21ManagerOptions } from "./session.js";
import { sessionToIdentity, type SessionStore } from "./session-store.js";
import type { TransactionalStore } from "../store/types.js";
import type {
  AuthResolver,
  OAuthTokenResponse,
  StoredOAuthSession,
  StoredSession,
} from "./types.js";

const DEFAULT_EXPIRY_SKEW_MS = 30_000;

export function createSessionResolver(
  options: OAuth21ManagerOptions,
  state: SessionStore,
): AuthResolver {
  const { sessionKey, client, ensureClientLoaded } = state;
  return createStoredSessionResolver<StoredOAuthSession>({
    ...options,
    sessionKey,
    canRefresh: (session) =>
      Boolean(session.refreshToken) || session.grantFlow === "client_credentials",
    async renew(current, signal) {
      await ensureClientLoaded();
      const resource = current.resource ?? options.resource;
      if (current.grantFlow === "client_credentials")
        return client.requestClientCredentials({
          scope: current.scopes.join(" "),
          resource,
          signal,
        });
      return client.refreshToken({ refreshToken: current.refreshToken!, resource, signal });
    },
  });
}

/** Session rotation is shared by OAuth and project-defined sign-in endpoints. */
export function createStoredSessionResolver<T extends StoredSession>(options: {
  store: TransactionalStore;
  sessionKey: string;
  proactiveRefreshSkewMs?: number;
  staticBearerToken?: string;
  scopes?: readonly string[];
  accepts?(session: T): boolean;
  canRefresh(session: T): boolean;
  renew(session: T, signal: AbortSignal): Promise<OAuthTokenResponse>;
}): AuthResolver {
  const { sessionKey } = options;
  const accepts = (session: T | null): session is T =>
    !!session && (options.accepts?.(session) ?? true);
  const usable = (session: T) =>
    session.expiresAt !== undefined && session.expiresAt <= Date.now()
      ? null
      : sessionToIdentity(session);
  const skewMs = options.proactiveRefreshSkewMs ?? DEFAULT_EXPIRY_SKEW_MS;
  const refreshSf = createSingleflight<AuthIdentity | null>("Token refresh cancelled");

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
        return options.store.transact<AuthIdentity | null, T>(
          sessionKey,
          async (tx) => {
            const current = tx.read();
            // Guard: never resurrect a logged-out or switched session.
            if (!accepts(current) || current.sessionId !== failed.sessionId) return null;

            // Another process/request already rotated the token for this session — reuse it.
            if (current.accessToken !== failed.token) {
              return usable(current);
            }

            let nextToken: OAuthTokenResponse;
            try {
              if (!options.canRefresh(current)) return null;
              nextToken = await options.renew(current, sharedSignal);
              sharedSignal.throwIfAborted();
            } catch (error) {
              if (error instanceof AuthenticationError && !error.retryable) {
                tx.clear();
                return null;
              }
              throw error;
            }

            const now = Date.now();
            const updated: T = {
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
            return usable(updated);
          },
          { signal: sharedSignal },
        );
      },
      signal,
    );
  }

  return {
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
      const session = await options.store.get<T>(sessionKey);
      if (!accepts(session)) return null;
      const identity = sessionToIdentity(session);

      const now = Date.now();
      const isExpired = session.expiresAt !== undefined && session.expiresAt <= now;
      const canRefresh = options.canRefresh(session);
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
          return session.expiresAt !== undefined && session.expiresAt <= Date.now()
            ? null
            : identity;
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
}
