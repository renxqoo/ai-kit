import { randomUUID } from "node:crypto";
import { NetworkError } from "../errors/index.js";
import type { AuthIdentity } from "../tool/types.js";
import { OAuth21Client } from "./client.js";
import type { OAuth21ManagerOptions } from "./session.js";
import type {
  OAuthGrantFlow,
  OAuthTokenResponse,
  StoredOAuthClient,
  StoredOAuthSession,
  StoredSession,
} from "./types.js";

export type SessionStore = ReturnType<typeof createSessionStore>;
export function createSessionStore(options: OAuth21ManagerOptions) {
  const sessionKey = `oauth:session:${options.namespace}`;
  const clientKey = `oauth:client:${options.namespace}`;
  const client = new OAuth21Client(options);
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

    const session: StoredOAuthSession = {
      ...newSession(token, profile ?? undefined, requestedScope),
      grantFlow: flow,
      ...(options.resource ? { resource: options.resource } : {}),
    };

    await options.store.set(sessionKey, session);
    return sessionToIdentity(session);
  }

  return { client, clientKey, sessionKey, ensureClientLoaded, persistToken };
}

/** Initialize a new login. Refreshes retain the existing session ID. */
export function newSession(
  token: OAuthTokenResponse,
  profile?: StoredSession["user"],
  requestedScope?: string,
): StoredSession {
  const now = Date.now();
  return {
    sessionId: randomUUID(),
    accessToken: token.access_token,
    ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
    ...(typeof token.expires_in === "number" ? { expiresAt: now + token.expires_in * 1000 } : {}),
    scopes: (token.scope ?? requestedScope ?? "").split(/\s+/).filter(Boolean),
    ...(profile?.subject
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
}

export function sessionToIdentity(session: StoredSession): AuthIdentity {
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
