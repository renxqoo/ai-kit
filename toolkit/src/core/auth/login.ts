import { createHash } from "node:crypto";
import { AuthenticationError, NetworkError, ValidationError } from "../errors/index.js";
import { makeCancelledError, sleepAbortable } from "../store/concurrency.js";
import { openLoopbackCallback } from "./callback-server.js";
import { computeCodeChallenge, generateCodeVerifier, generateState } from "./pkce.js";
import type { LoginOptions, LoginResult, OAuth21ManagerOptions } from "./session.js";
import type { SessionStore } from "./session-store.js";

export function createLogin(options: OAuth21ManagerOptions, state: SessionStore) {
  const { client, ensureClientLoaded, persistToken } = state;
  const defaultScope = options.scopes?.join(" ");
  const defaultFlow = options.defaultFlow ?? "authorization_code";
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

  return async function login(loginOpts: LoginOptions = {}): Promise<LoginResult> {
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
      const callback = await openLoopbackCallback({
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
  };
}
